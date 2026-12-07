import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminHandler } from '../src/http/admin-routes.mjs';
import { hashCsrfToken, hashSessionToken } from '../src/security/admin-auth.mjs';
import { createSessionSecrets } from '../src/security/admin-auth.mjs';
import { ApplicationError } from '../src/domain/errors.mjs';

const ORIGIN = 'https://panel.example.vercel.app';
const CONFIG = { origin: ORIGIN, secureCookies: true };

test('admin bot-token routes enforce session, CSRF and step-up and never return the token', async () => {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const csrfHash = hashCsrfToken(secrets.csrfToken);
  const session = {
    adminId: '20000000-0000-4000-8000-000000000002',
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: csrfHash,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  let savedToken = null;
  let freshnessChecks = 0;
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction(work) {
      return work({ async decideSubmissionAndQueue(input) {
        return { id: input.submissionId, state: input.decision === 'approve' ? 'approved' : 'rejected', version: input.expectedVersion + 1 };
      } });
    },
  };
  const authService = {
    async requireFullSession(token) {
      assert.equal(token, secrets.sessionToken);
      return { sessionTokenHash: sessionHash, session };
    },
    async requireFreshStepUp(receivedSession) {
      assert.equal(receivedSession, session);
      freshnessChecks += 1;
      return true;
    },
  };
  const botIntegrationService = {
    async getStatus() { return { configured: false, status: 'not_configured', username: null }; },
    async saveToken({ actor, token }) {
      assert.equal(actor, session);
      savedToken = token;
      return { configured: true, status: 'active', username: 'sample_bot' };
    },
    async disconnect({ actor }) {
      assert.equal(actor, session);
      return { configured: false, status: 'disabled', username: null };
    },
  };
  const handler = createAdminHandler({ authService, botIntegrationService, repository, config: CONFIG });

  async function invoke(method, url, { headers = {}, body } = {}) {
    const result = {};
    const req = { method, url, headers, body, resume() {} };
    const res = {
      writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
      end(content) { result.body = content; },
    };
    await handler(req, res);
    result.json = JSON.parse(result.body);
    return result;
  }

  const cookie = `__Host-panel_session=${secrets.sessionToken}; __Host-panel_csrf=${secrets.csrfToken}`;
  const rejected = await invoke('POST', '/api/admin/bot-token', {
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    body: { token: 'should-not-be-saved' },
  });
  assert.equal(rejected.status, 403);
  assert.deepEqual(rejected.json, { error: 'CSRF_INVALID' });
  assert.equal(savedToken, null);

  const token = '123456:private-sentinel-token';
  const accepted = await invoke('POST', '/api/admin/bot-token', {
    headers: {
      origin: ORIGIN,
      cookie,
      'content-type': 'application/json',
      'x-csrf-token': secrets.csrfToken,
    },
    body: { token },
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.json, { ok: true, configured: true, status: 'active', username: 'sample_bot' });
  assert.doesNotMatch(accepted.body, /private-sentinel-token/);
  assert.equal(savedToken, token);
  assert.equal(freshnessChecks, 1);

  const status = await invoke('GET', '/api/admin/bot-token', { headers: { cookie } });
  assert.equal(status.status, 200);
  assert.equal(status.json.configured, false);
  assert.match(status.headers['cache-control'], /no-store/);

  const decisionBody = { submissionId: '123e4567-e89b-42d3-a456-426614174001', decision: 'approve', expectedVersion: 0 };
  const deniedDecision = await invoke('POST', '/api/admin/submission-decision', {
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' }, body: decisionBody,
  });
  assert.equal(deniedDecision.status, 403);
  const decision = await invoke('POST', '/api/admin/submission-decision', {
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-csrf-token': secrets.csrfToken }, body: decisionBody,
  });
  assert.equal(decision.status, 200);
  assert.deepEqual(decision.json.submission, { id: decisionBody.submissionId, state: 'approved', version: 1 });
  assert.equal(freshnessChecks, 2);
  const getDecision = await invoke('GET', '/api/admin/submission-decision', { headers: { cookie } });
  assert.equal(getDecision.status, 405);
});

test('webhook activation routes gate on session/CSRF/step-up and call Telegram with the server secret', async () => {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const csrfHash = hashCsrfToken(secrets.csrfToken);
  const session = {
    adminId: '20000000-0000-4000-8000-000000000003',
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: csrfHash,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const audits = [];
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async getActiveBotToken() {
      return '123456:active-bot-token';
    },
    async transaction(work) {
      // Regression: appendAudit lives on the transaction object only — calling
      // repository.appendAudit directly threw a raw TypeError and 500'd every
      // webhook enable/disable/drain in production.
      return work({
        async appendAudit(event) {
          audits.push(event);
        },
      });
    },
  };
  const authService = {
    async requireFullSession() {
      return { sessionTokenHash: sessionHash, session };
    },
    async requireFreshStepUp() {
      return true;
    },
  };
  const botIntegrationService = {
    async getStatus() {
      return { configured: true, status: 'active', username: 'sample_bot' };
    },
  };
  const telegramCalls = [];
  // What Telegram reports for the live registration; the first value is the list the
  // panel stored before the discovery update types existed.
  let liveAllowedUpdates = ['message', 'channel_post', 'callback_query'];
  const telegramFactory = (token) => ({
    async setWebhook(input) {
      telegramCalls.push({ method: 'setWebhook', token, input });
      liveAllowedUpdates = [...input.allowedUpdates];
      return true;
    },
    async deleteWebhook(input) {
      telegramCalls.push({ method: 'deleteWebhook', token, input });
      return true;
    },
    async getWebhookInfo() {
      telegramCalls.push({ method: 'getWebhookInfo', token });
      return {
        url: `${ORIGIN}/webhooks/telegram`,
        pendingUpdateCount: 0,
        lastErrorMessage: null,
        allowedUpdates: liveAllowedUpdates,
      };
    },
  });
  const env = { TELEGRAM_WEBHOOK_SECRET: 'whsec_test_secret_value', TELEGRAM_WEBHOOK_ENABLED: '1' };
  const handler = createAdminHandler({
    authService, botIntegrationService, repository, config: CONFIG, telegramFactory, env,
  });

  async function invoke(method, url, { headers = {}, body } = {}) {
    const result = {};
    const req = { method, url, headers, body, resume() {} };
    const res = {
      writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
      end(content) { result.body = content; },
    };
    await handler(req, res);
    result.json = JSON.parse(result.body);
    return result;
  }

  const cookie = `__Host-panel_session=${secrets.sessionToken}; __Host-panel_csrf=${secrets.csrfToken}`;
  const authHeaders = {
    origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-csrf-token': secrets.csrfToken,
  };

  const status = await invoke('GET', '/api/admin/webhook', { headers: { cookie } });
  assert.equal(status.status, 200);
  assert.equal(status.json.webhook.enabled, true);
  assert.equal(status.json.webhook.secretConfigured, true);
  assert.equal(status.json.webhook.url, `${ORIGIN}/webhooks/telegram`);
  assert.equal(status.json.webhook.registered, true, 'status must reflect live Telegram state');
  assert.equal(status.json.webhook.liveState, 'ok');
  assert.equal(status.json.webhook.lastError, null);
  // A registration stored before the discovery types existed is registered and alive,
  // but the bot can never learn that it was added to a group: the panel must see that.
  assert.deepEqual(status.json.webhook.allowedUpdates, ['message', 'channel_post', 'callback_query']);
  assert.deepEqual(status.json.webhook.missingDiscoveryUpdates, ['my_chat_member']);
  assert.equal(status.json.webhook.discoveryOk, false);

  const rejected = await invoke('POST', '/api/admin/webhook/enable', {
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
  });
  assert.equal(rejected.status, 403);
  assert.equal(telegramCalls.filter((c) => c.method === 'setWebhook').length, 0, 'no Telegram call without CSRF');

  const enabled = await invoke('POST', '/api/admin/webhook/enable', {
    headers: authHeaders, body: {},
  });
  assert.equal(enabled.status, 200);
  assert.equal(enabled.json.webhook.enabled, true);
  const setCalls = telegramCalls.filter((c) => c.method === 'setWebhook');
  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].token, '123456:active-bot-token');
  assert.equal(setCalls[0].input.url, `${ORIGIN}/webhooks/telegram`);
  assert.equal(setCalls[0].input.secretToken, env.TELEGRAM_WEBHOOK_SECRET);
  // my_chat_member / chat_member are what make a newly added chat "known";
  // without them no destination can be configured.
  assert.deepEqual(setCalls[0].input.allowedUpdates, [
    'message', 'callback_query', 'channel_post', 'my_chat_member', 'chat_member',
  ]);
  assert.deepEqual(enabled.json.webhook.allowedUpdates, [
    'message', 'callback_query', 'channel_post', 'my_chat_member', 'chat_member',
  ]);
  assert.equal(audits[0].action, 'webhook.enable');

  // Registering again is what changes what an existing registration delivers.
  const renewed = await invoke('GET', '/api/admin/webhook', { headers: { cookie } });
  assert.deepEqual(renewed.json.webhook.missingDiscoveryUpdates, []);
  assert.equal(renewed.json.webhook.discoveryOk, true);
  // Telegram's own default set (no stored list) delivers both discovery types.
  liveAllowedUpdates = null;
  const byDefault = await invoke('GET', '/api/admin/webhook', { headers: { cookie } });
  assert.equal(byDefault.json.webhook.allowedUpdates, null);
  assert.deepEqual(byDefault.json.webhook.missingDiscoveryUpdates, []);
  assert.equal(byDefault.json.webhook.discoveryOk, true);

  const disabled = await invoke('POST', '/api/admin/webhook/disable', {
    headers: authHeaders, body: {},
  });
  assert.equal(disabled.status, 200);
  const delCalls = telegramCalls.filter((c) => c.method === 'deleteWebhook');
  assert.equal(delCalls.length, 1);
  assert.equal(audits[1].action, 'webhook.disable');

  const wrongMethod = await invoke('GET', '/api/admin/webhook/enable', { headers: { cookie } });
  assert.equal(wrongMethod.status, 405);

  // Fail closed when the environment secret is missing.
  const noSecretHandler = createAdminHandler({
    authService,
    botIntegrationService,
    repository,
    config: CONFIG,
    telegramFactory,
    env: {},
  });
  const missingSecret = await (async () => {
    const result = {};
    const req = {
      method: 'POST',
      url: '/api/admin/webhook/enable',
      headers: authHeaders,
      body: {},
      resume() {},
    };
    const res = {
      writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
      end(content) { result.body = content; },
    };
    await noSecretHandler(req, res);
    result.json = JSON.parse(result.body);
    return result;
  })();
  assert.equal(missingSecret.status, 503);
  assert.deepEqual(missingSecret.json, { error: 'WEBHOOK_SECRET_MISSING' });
});

test('QR owner-login routes seal state in a cookie and never expose the session', async () => {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const csrfHash = hashCsrfToken(secrets.csrfToken);
  const session = {
    adminId: '20000000-0000-4000-8000-000000000004',
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: csrfHash,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction() {
      throw new Error('injected owner service must own all transactions');
    },
  };
  const authService = {
    async requireFullSession() {
      return { sessionTokenHash: sessionHash, session };
    },
    async requireFreshStepUp() {
      return true;
    },
  };
  const botIntegrationService = {
    async getStatus() {
      return { configured: true, status: 'active', username: 'sample_bot' };
    },
  };
  const qrState = {
    phase: 'qr',
    token: 'qr-token-value',
    expiresAt: Date.now() + 30_000,
    sessionString: 'unauthorized-auth-session-sentinel',
  };
  let startCalls = 0;
  let pollCalls = 0;
  const ownerSessionService = {
    async status() {
      return { status: 'disconnected', connected: false, ownerUserId: null, connectedAt: null, loginConfigured: true };
    },
    async startQrLogin() {
      startCalls += 1;
      return { status: 'qr', state: qrState };
    },
    async pollQrLogin(state) {
      pollCalls += 1;
      assert.equal(state.sessionString, qrState.sessionString, 'poll must round-trip the sealed state');
      return { status: 'connected', ownerUserId: '777001' };
    },
    async revokeAndDisconnect() {
      return { status: 'disconnected', revoked: false };
    },
  };
  const handler = createAdminHandler({
    authService,
    botIntegrationService,
    repository,
    config: { ...CONFIG, rateLimitSecret: 'r'.repeat(48) },
    ownerSessionService,
    env: {},
  });

  async function invoke(method, url, { headers = {}, body } = {}) {
    const result = {};
    const req = { method, url, headers, body, resume() {} };
    const res = {
      writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
      end(content) { result.body = content; },
    };
    await handler(req, res);
    result.json = JSON.parse(result.body);
    return result;
  }

  const cookie = `__Host-panel_session=${secrets.sessionToken}; __Host-panel_csrf=${secrets.csrfToken}`;
  const authHeaders = {
    origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-csrf-token': secrets.csrfToken,
  };

  const started = await invoke('POST', '/api/admin/owner-session/qr/start', {
    headers: authHeaders, body: {},
  });
  assert.equal(started.status, 200);
  assert.equal(startCalls, 1);
  assert.equal(started.json.login.status, 'qr');
  assert.match(started.json.login.qrDataUrl, /^data:image\/png;base64,/);
  const sealed = started.headers['set-cookie'];
  assert.match(sealed, /owner_login_state=/);
  assert.match(sealed, /HttpOnly/);
  assert.match(sealed, /SameSite=Strict/);
  assert.doesNotMatch(started.body, /unauthorized-auth-session-sentinel/, 'state must never appear in the body');
  assert.doesNotMatch(started.body, /qr-token-value/, 'qr token payload must not leak as plain text');

  const noCookie = await invoke('POST', '/api/admin/owner-session/qr/poll', {
    headers: authHeaders, body: {},
  });
  assert.equal(noCookie.status, 409);
  assert.deepEqual(noCookie.json, { error: 'OWNER_LOGIN_EXPIRED' });
  assert.equal(pollCalls, 0);

  const loginCookie = sealed.split(';')[0];
  const polled = await invoke('POST', '/api/admin/owner-session/qr/poll', {
    headers: { ...authHeaders, cookie: `${cookie}; ${loginCookie}` },
    body: {},
  });
  assert.equal(polled.status, 200);
  assert.equal(pollCalls, 1);
  assert.equal(polled.json.login.status, 'connected');
  assert.equal(polled.json.login.ownerUserId, '777001');
  assert.match(polled.headers['set-cookie'], /Max-Age=0/, 'connected must clear the sealed cookie');
  assert.doesNotMatch(polled.body, /unauthorized-auth-session-sentinel/);
});

test('owner-login outcomes are audited as structural facts only', async () => {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const csrfHash = hashCsrfToken(secrets.csrfToken);
  const session = {
    adminId: '20000000-0000-4000-8000-000000000004',
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: csrfHash,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const audits = [];
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction(fn) {
      return fn({ async appendAudit(event) { audits.push(event); } });
    },
  };
  const authService = {
    async requireFullSession() {
      return { sessionTokenHash: sessionHash, session };
    },
    async requireFreshStepUp() {
      return true;
    },
  };
  const botIntegrationService = {
    async getStatus() {
      return { configured: true, status: 'active', username: 'sample_bot' };
    },
  };
  const qrState = {
    phase: 'qr',
    token: 'qr-token-value',
    expiresAt: Date.now() + 30_000,
    sessionString: 'unauthorized-auth-session-sentinel',
  };
  let pollOutcome = null;
  let passwordState = null;
  let passwordSent = null;
  const ownerSessionService = {
    async status() {
      return { status: 'disconnected', connected: false };
    },
    async startQrLogin() {
      return { status: 'qr', state: qrState };
    },
    async pollQrLogin() {
      if (pollOutcome instanceof Error) throw pollOutcome;
      return pollOutcome;
    },
    async completeQrLoginWithPassword(state, password) {
      passwordState = state;
      passwordSent = password;
      if (pollOutcome instanceof Error) throw pollOutcome;
      return pollOutcome;
    },
    async revokeAndDisconnect() {
      return { status: 'disconnected', revoked: false };
    },
  };
  const handler = createAdminHandler({
    authService,
    botIntegrationService,
    repository,
    config: { ...CONFIG, rateLimitSecret: 'r'.repeat(48) },
    ownerSessionService,
    env: {},
  });
  const headers = {
    origin: ORIGIN,
    cookie: `__Host-panel_session=${secrets.sessionToken}; __Host-panel_csrf=${secrets.csrfToken}`,
    'content-type': 'application/json',
    'x-csrf-token': secrets.csrfToken,
  };
  async function invoke(url, loginCookie, body = {}) {
    const result = {};
    const req = {
      method: 'POST',
      url,
      headers: loginCookie ? { ...headers, cookie: `${headers.cookie}; ${loginCookie}` } : headers,
      body,
      resume() {},
    };
    const res = {
      writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
      end(content) { result.body = content; },
    };
    await handler(req, res);
    return { status: result.status, headers: result.headers, json: JSON.parse(result.body) };
  }

  const originalError = console.error;
  console.error = () => {};
  try {
    const started = await invoke('/api/admin/owner-session/qr/start');
    assert.equal(started.status, 200);
    const loginCookie = started.headers['set-cookie'].split(';')[0];

    // Telegram says this auth session cannot continue: the panel gets a code it can
    // explain, and the audit trail records the step, the code and the Telegram name.
    const restart = new ApplicationError('OWNER_QR_RESTART', 409);
    restart.rpc = 'AUTH_RESTART';
    pollOutcome = restart;
    const failed = await invoke('/api/admin/owner-session/qr/poll', loginCookie);
    assert.equal(failed.status, 409);
    assert.deepEqual(failed.json, { error: 'OWNER_QR_RESTART' });
    assert.deepEqual(audits.at(-1), {
      actorAdminId: session.adminId,
      action: 'owner_login.failed',
      resourceType: 'owner_session',
      metadata: {
        step: 'qr/poll', code: 'OWNER_QR_RESTART', rpc: 'AUTH_RESTART',
        phase: null, transport: null, cause: null, dcId: null,
      },
    });

    // Anything that is not a Telegram error name stays out of the metadata.
    const generic = new ApplicationError('MTProto_RPC_FAILED', 502);
    generic.rpc = 'not a telegram error name';
    pollOutcome = generic;
    const genericResponse = await invoke('/api/admin/owner-session/qr/poll', loginCookie);
    assert.equal(genericResponse.status, 502);
    assert.equal(audits.at(-1).metadata.rpc, null);

    // The structural facts a retry needs to be diagnosed without function logs:
    // which phase, which port, a bound timeout vs. a transport error, which DC.
    const migrated = new ApplicationError('MTProto_CONNECT_FAILED', 502);
    migrated.phase = 'migrate';
    migrated.dcId = 2;
    migrated.transport = 'port443';
    migrated.cause = 'TIMEOUT';
    pollOutcome = migrated;
    const migratedResponse = await invoke('/api/admin/owner-session/qr/poll', loginCookie);
    assert.equal(migratedResponse.status, 502);
    assert.deepEqual(audits.at(-1).metadata, {
      step: 'qr/poll', code: 'MTProto_CONNECT_FAILED', rpc: null,
      phase: 'migrate', transport: 'port443', cause: 'TIMEOUT', dcId: 2,
    });

    // A missing cookie is audited too, and the service is never called.
    pollOutcome = new Error('must not run');
    const expired = await invoke('/api/admin/owner-session/qr/poll');
    assert.equal(expired.status, 409);
    assert.deepEqual(expired.json, { error: 'OWNER_LOGIN_EXPIRED' });
    assert.deepEqual(audits.at(-1).metadata, {
      step: 'qr/poll', code: 'OWNER_LOGIN_EXPIRED', rpc: null,
      phase: null, transport: null, cause: null, dcId: null,
    });

    pollOutcome = { status: 'connected', ownerUserId: '777001' };
    const connected = await invoke('/api/admin/owner-session/qr/poll', loginCookie);
    assert.equal(connected.status, 200);
    assert.deepEqual(audits.at(-1), {
      actorAdminId: session.adminId,
      action: 'owner_login.connected',
      resourceType: 'owner_session',
      metadata: { step: 'qr/poll', ownerUserId: '777001', migratedToDc: null },
    });

    // A login that had to move to the account's home DC is recorded as such.
    pollOutcome = { status: 'connected', ownerUserId: '777001', migratedToDc: 2 };
    const migratedConnected = await invoke('/api/admin/owner-session/qr/poll', loginCookie);
    assert.equal(migratedConnected.status, 200);
    assert.deepEqual(audits.at(-1).metadata, {
      step: 'qr/poll', ownerUserId: '777001', migratedToDc: 2,
    });

    // Two-step verification: the scan is accepted, but Telegram will not hand over
    // the authorization until the cloud password is checked on this auth session.
    pollOutcome = {
      status: 'password_required',
      hint: 'my hint',
      migratedToDc: 2,
      state: { ...qrState, sessionString: 'home-dc-pending-session-sentinel' },
    };
    const passwordRequired = await invoke('/api/admin/owner-session/qr/poll', loginCookie);
    assert.equal(passwordRequired.status, 200);
    assert.deepEqual(passwordRequired.json, {
      ok: true,
      login: { status: 'password_required', hint: 'my hint', expiresAt: qrState.expiresAt },
    });
    assert.equal(audits.at(-1).action, 'owner_login.password_required');
    assert.deepEqual(audits.at(-1).metadata, { step: 'qr/poll', migratedToDc: 2 });
    // The sealed state now carries the session the password has to be checked on —
    // in the cookie only.
    const passwordCookie = passwordRequired.headers['set-cookie'].split(';')[0];
    assert.notEqual(passwordCookie, loginCookie);
    assert.equal(passwordCookie.includes('home-dc-pending-session-sentinel'), false);

    // A wrong password is a retry, not a restart: the login state stays sealed.
    const wrongPassword = new ApplicationError('OWNER_PASSWORD_INVALID', 400);
    wrongPassword.rpc = 'PASSWORD_HASH_INVALID';
    wrongPassword.phase = 'password';
    pollOutcome = wrongPassword;
    const wrongResponse = await invoke('/api/admin/owner-session/qr/password', passwordCookie, {
      password: 'wrong-password-sentinel',
    });
    assert.equal(wrongResponse.status, 400);
    assert.deepEqual(wrongResponse.json, { error: 'OWNER_PASSWORD_INVALID' });
    assert.deepEqual(audits.at(-1).metadata, {
      step: 'qr/password', code: 'OWNER_PASSWORD_INVALID', rpc: 'PASSWORD_HASH_INVALID',
      phase: 'password', transport: null, cause: null, dcId: null,
    });
    assert.equal(passwordState.sessionString, 'home-dc-pending-session-sentinel');
    assert.equal(passwordSent, 'wrong-password-sentinel');

    pollOutcome = { status: 'connected', ownerUserId: '777001', migratedToDc: null };
    const passwordConnected = await invoke('/api/admin/owner-session/qr/password', passwordCookie, {
      password: 'cloud-password-sentinel',
    });
    assert.equal(passwordConnected.status, 200);
    assert.deepEqual(passwordConnected.json, {
      ok: true,
      login: { status: 'connected', ownerUserId: '777001' },
    });
    assert.match(passwordConnected.headers['set-cookie'], /^owner_login_state=;/);
    assert.deepEqual(audits.at(-1), {
      actorAdminId: session.adminId,
      action: 'owner_login.connected',
      resourceType: 'owner_session',
      metadata: { step: 'qr/password', ownerUserId: '777001', migratedToDc: null },
    });

    // Without a pending login the password step cannot run at all.
    pollOutcome = new Error('must not run');
    const noState = await invoke('/api/admin/owner-session/qr/password', undefined, {
      password: 'cloud-password-sentinel',
    });
    assert.equal(noState.status, 409);
    assert.deepEqual(noState.json, { error: 'OWNER_LOGIN_EXPIRED' });
    assert.deepEqual(audits.at(-1).metadata, {
      step: 'qr/password', code: 'OWNER_LOGIN_EXPIRED', rpc: null,
      phase: null, transport: null, cause: null, dcId: null,
    });
  } finally {
    console.error = originalError;
  }
  assert.equal(
    JSON.stringify(audits).includes('unauthorized-auth-session-sentinel'),
    false,
    'the auth session must never reach the audit trail',
  );
  assert.equal(
    JSON.stringify(audits).includes('password-sentinel'),
    false,
    'the cloud password must never reach the audit trail',
  );
});

test('GET /api/admin/destinations uses the repository destination-bindings query', async () => {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const session = {
    adminId: '20000000-0000-4000-8000-000000000004',
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: hashCsrfToken(secrets.csrfToken),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const row = Object.freeze({
    environment: 'production',
    purpose: 'publish',
    chatId: '-1001234567890',
    chatType: 'channel',
    title: 'Sample channel',
    username: null,
    active: true,
    verifiedAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction(work) {
      return work({
        // Regression: the route used to call a nonexistent listDestinations()
        // and every GET /destinations returned INTERNAL_ERROR in production.
        async listDestinationBindings() { return [row]; },
      });
    },
  };
  const handler = createAdminHandler({
    authService: { async requireFullSession() { return { sessionTokenHash: sessionHash, session }; } },
    botIntegrationService: { async getStatus() { return { configured: false, status: 'not_configured' }; } },
    repository,
    config: CONFIG,
  });
  const result = {};
  const req = { method: 'GET', url: '/api/admin/destinations', headers: { cookie: `__Host-panel_session=${secrets.sessionToken}` }, resume() {} };
  const res = {
    writeHead(status, headers) { result.status = status; result.headers = headers; },
    end(body) { result.body = body; },
  };
  await handler(req, res);
  result.json = JSON.parse(result.body);
  assert.equal(result.status, 200);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.destinations.length, 1);
  assert.deepEqual(result.json.destinations[0], row);
});

test('GET /api/admin/known-chats lists the active chats the bot registered and is read-only', async () => {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const session = {
    adminId: '20000000-0000-4000-8000-000000000004',
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: hashCsrfToken(secrets.csrfToken),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const chats = [Object.freeze({
    chatId: '-5453329721',
    chatType: 'supergroup',
    title: 'Review group',
    username: null,
    evidenceUpdateTypes: Object.freeze(['my_chat_member']),
    botStatus: 'administrator',
    canPostMessages: true,
    lastSeenUpdateId: '341061848',
    lastSeenAt: '2026-12-07T00:20:00.000Z',
    active: true,
  })];
  let requested = null;
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction(work) {
      return work({
        async listKnownChats(options) {
          requested = options;
          return chats;
        },
      });
    },
  };
  const handler = createAdminHandler({
    authService: { async requireFullSession() { return { sessionTokenHash: sessionHash, session }; } },
    botIntegrationService: { async getStatus() { return { configured: false, status: 'not_configured' }; } },
    repository,
    config: CONFIG,
  });
  const invoke = async (method, url) => {
    const result = {};
    const req = {
      method,
      url,
      headers: { cookie: `__Host-panel_session=${secrets.sessionToken}` },
      resume() {},
    };
    const res = {
      writeHead(status, headers) { result.status = status; result.headers = headers; },
      end(body) { result.body = body; },
    };
    await handler(req, res);
    result.json = JSON.parse(result.body);
    return result;
  };

  const listed = await invoke('GET', '/api/admin/known-chats');
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.json, { ok: true, knownChats: chats });
  // Only chats the destination form can accept; a removed bot is not offered.
  assert.deepEqual(requested, { activeOnly: true });

  // The route only reads; nothing can be written through it.
  const written = await invoke('POST', '/api/admin/known-chats');
  assert.equal(written.status, 405);
  assert.equal(written.headers.allow, 'GET');
  assert.deepEqual(written.json, { error: 'METHOD_NOT_ALLOWED' });
});

function createStepUpHarness(adminId) {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const csrfHash = hashCsrfToken(secrets.csrfToken);
  const session = {
    adminId,
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: csrfHash,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const authService = {
    async requireFullSession() { return { sessionTokenHash: sessionHash, session }; },
    async requireFreshStepUp() { return true; },
  };
  const botIntegrationService = {
    async getStatus() { return { configured: false, status: 'not_configured' }; },
  };
  const cookie = `__Host-panel_session=${secrets.sessionToken}; __Host-panel_csrf=${secrets.csrfToken}`;
  const authHeaders = {
    origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-csrf-token': secrets.csrfToken,
  };
  async function invoke(handler, method, url, { headers = {}, body } = {}) {
    const result = {};
    const req = { method, url, headers, body, resume() {} };
    const res = {
      writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
      end(content) { result.body = content; },
    };
    await handler(req, res);
    result.json = JSON.parse(result.body);
    return result;
  }
  return { session, sessionHash, authService, botIntegrationService, authHeaders, invoke };
}

test('telegram-admin routes use the real repository contract and return the refreshed list', async () => {
  const harness = createStepUpHarness('20000000-0000-4000-8000-000000000005');
  const { session, sessionHash, authService, botIntegrationService, authHeaders, invoke } = harness;
  const calls = [];
  let admins = [];
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction(work) {
      return work({
        // Regression: the route called upsertTelegramAdmin({ telegramUserId,
        // displayName, createdBy }) and removeTelegramAdmin(), neither of which
        // matches the repository, so add and remove both failed at runtime.
        async upsertTelegramAdmin(input) {
          calls.push(['upsert', input]);
          admins = [{
            userId: String(input.userId),
            label: input.label,
            active: true,
            updatedAt: '2026-12-01T00:00:00.000Z',
          }];
        },
        async deleteTelegramAdmin(input) {
          calls.push(['delete', input]);
          admins = admins.filter((admin) => admin.userId !== String(input.userId));
          return true;
        },
        async listTelegramAdmins() {
          calls.push(['list']);
          return admins;
        },
      });
    },
  };
  const handler = createAdminHandler({
    authService, botIntegrationService, repository, config: CONFIG, env: {},
  });

  const added = await invoke(handler, 'POST', '/api/admin/telegram-admins', {
    headers: authHeaders, body: { telegramUserId: '123456789', displayName: '  Chief Editor  ' },
  });
  assert.equal(added.status, 200);
  assert.deepEqual(calls[0], ['upsert', {
    userId: '123456789', label: 'Chief Editor', addedBy: session.adminId,
  }]);
  assert.deepEqual(added.json.admins, [{
    userId: '123456789', label: 'Chief Editor', active: true, updatedAt: '2026-12-01T00:00:00.000Z',
  }]);

  calls.length = 0;
  const derived = await invoke(handler, 'POST', '/api/admin/telegram-admins', {
    headers: authHeaders, body: { telegramUserId: '987654321' },
  });
  assert.equal(derived.status, 200);
  assert.deepEqual(calls[0], ['upsert', {
    userId: '987654321', label: 'admin-987654321', addedBy: session.adminId,
  }]);

  calls.length = 0;
  const removed = await invoke(handler, 'DELETE', '/api/admin/telegram-admins/123456789', {
    headers: authHeaders,
  });
  assert.equal(removed.status, 200);
  assert.deepEqual(calls[0], ['delete', { userId: 123456789 }]);
  assert.deepEqual(removed.json.admins, [{
    userId: '987654321', label: 'admin-987654321', active: true, updatedAt: '2026-12-01T00:00:00.000Z',
  }]);
});

test('POST /api/admin/drain reports and audits the real dispatcher summary', async () => {
  const harness = createStepUpHarness('20000000-0000-4000-8000-000000000006');
  const { session, sessionHash, authService, botIntegrationService, authHeaders, invoke } = harness;
  const audits = [];
  const completed = [];
  let claims = 0;
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction(work) {
      return work({
        async claimOutboxJob() {
          claims += 1;
          return claims === 1
            ? { id: '30000000-0000-4000-8000-000000000001', jobType: 'reconcile', payload: {}, attempts: 1 }
            : null;
        },
        async completeOutboxJob(input) { completed.push(input); },
        async appendAudit(event) { audits.push(event); },
      });
    },
  };
  const handler = createAdminHandler({
    authService, botIntegrationService, repository, config: CONFIG, env: {},
  });

  const drained = await invoke(handler, 'POST', '/api/admin/drain', { headers: authHeaders, body: {} });
  assert.equal(drained.status, 200);
  // Regression: the route audited `summary.processed`, which the dispatcher never
  // returns, so every drain was recorded as 0 and the panel always said "queue empty".
  assert.deepEqual(drained.json, {
    ok: true, processed: 1, claimed: 1, completed: 1, deferred: 0, failed: 0, uncertain: 0,
  });
  assert.equal(completed.length, 1);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'outbox.drain');
  assert.deepEqual(audits[0].metadata, {
    claimed: 1, completed: 1, deferred: 0, failed: 0, uncertain: 0,
  });
});

test('owner login failures reach the panel as their own codes, never as INTERNAL_ERROR', async () => {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const session = {
    adminId: '20000000-0000-4000-8000-000000000005',
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: hashCsrfToken(secrets.csrfToken),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction() {
      throw new Error('injected owner service must own all transactions');
    },
  };
  const authService = {
    async requireFullSession() { return { sessionTokenHash: sessionHash, session }; },
    async requireFreshStepUp() { return true; },
  };
  const botIntegrationService = {
    async getStatus() { return { configured: true, status: 'active', username: 'sample_bot' }; },
  };
  const headers = {
    origin: ORIGIN,
    cookie: `__Host-panel_session=${secrets.sessionToken}; __Host-panel_csrf=${secrets.csrfToken}`,
    'content-type': 'application/json',
    'x-csrf-token': secrets.csrfToken,
  };

  async function startWith(startQrLogin) {
    const handler = createAdminHandler({
      authService,
      botIntegrationService,
      repository,
      config: { ...CONFIG, rateLimitSecret: 'r'.repeat(48) },
      ownerSessionService: {
        async status() { return { status: 'disconnected', connected: false }; },
        startQrLogin,
        async pollQrLogin() { throw new Error('unused'); },
        async revokeAndDisconnect() { return { status: 'disconnected', revoked: false }; },
      },
      env: {},
    });
    const result = {};
    const req = { method: 'POST', url: '/api/admin/owner-session/qr/start', headers, body: {}, resume() {} };
    const res = {
      writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
      end(content) { result.body = content; },
    };
    await handler(req, res);
    return { status: result.status, json: JSON.parse(result.body) };
  }

  const originalError = console.error;
  const logs = [];
  console.error = (line) => logs.push(String(line));
  try {
    // Regression: the response filter only accepted uppercase codes, so every
    // MTProto_* failure was rewritten to INTERNAL_ERROR and the panel could not
    // explain why the QR login kept failing.
    for (const [code, status] of [
      ['MTProto_CONNECT_FAILED', 502],
      ['MTProto_CLIENT_UNAVAILABLE', 503],
      ['MTProto_RPC_FAILED', 502],
      ['FLOOD_WAIT_30', 429],
    ]) {
      const response = await startWith(async () => { throw new ApplicationError(code, status); });
      assert.equal(response.status, status);
      assert.deepEqual(response.json, { error: code });
    }

    // Anything unexpected inside the login steps gets one explicit code.
    const unexpected = await startWith(async () => { throw new TypeError('boom'); });
    assert.equal(unexpected.status, 502);
    assert.deepEqual(unexpected.json, { error: 'OWNER_LOGIN_FAILED' });
  } finally {
    console.error = originalError;
  }
  for (const line of logs) {
    const entry = JSON.parse(line);
    assert.equal(entry.event, 'admin_request_failed');
    assert.equal(entry.route, '/owner-session/qr/start');
    assert.equal(Object.hasOwn(entry, 'message'), false, 'the raw message must never be logged');
  }
});

test('owner forward destination routes gate the chat list on step-up and store only a live dialog', async () => {
  const secrets = createSessionSecrets();
  const sessionHash = hashSessionToken(secrets.sessionToken);
  const csrfHash = hashCsrfToken(secrets.csrfToken);
  const session = {
    adminId: '20000000-0000-4000-8000-000000000005',
    username: 'operator',
    role: 'superadmin',
    active: true,
    authLevel: 'full',
    stepUpVerifiedAt: new Date().toISOString(),
    mustRotateCredentials: false,
    csrfTokenHash: csrfHash,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  let stepUpFresh = false;
  let stored = null;
  const audits = [];
  const dialogs = [
    { peerKey: 'channel:5897088460', chatId: '-1005897088460', chatType: 'supergroup', title: 'Kir', username: null, canSend: true },
    { peerKey: 'channel:9998887776', chatId: '-1009998887776', chatType: 'channel', title: 'Feed', username: 'feed_channel', canSend: true },
    { peerKey: 'self:777001', chatId: '777001', chatType: 'self', title: 'Saved', username: null, canSend: true },
    { peerKey: 'channel:31337', chatId: '-10031337', chatType: 'supergroup', title: 'Read only', username: null, canSend: false },
  ];
  const listCalls = [];
  const repository = {
    async getAdminSession(receivedHash) {
      return receivedHash.equals(sessionHash) ? session : null;
    },
    async transaction(work) {
      return work({
        async getOwnerSession() {
          return { status: 'connected', ownerUserId: '777001', hasSession: true };
        },
        async getDestinationBinding({ environment, purpose }) {
          assert.deepEqual({ environment, purpose }, { environment: 'staging', purpose: 'moderation' });
          return { environment, purpose, chatId: '-1005897088460', chatType: 'supergroup', title: 'Kir', active: true };
        },
        async getOwnerForwardDestination() { return stored; },
        async upsertOwnerForwardDestination(selection) { stored = { ...selection, active: true }; },
        async clearOwnerForwardDestination() { const had = stored !== null; stored = null; return had; },
        async appendAudit(event) { audits.push(event); },
      });
    },
  };
  const authService = {
    async requireFullSession() {
      return { sessionTokenHash: sessionHash, session };
    },
    async requireFreshStepUp() {
      if (!stepUpFresh) throw new ApplicationError('STEP_UP_REQUIRED', 403);
      return true;
    },
  };
  const botIntegrationService = {
    async getStatus() { return { configured: true, status: 'active', username: 'sample_bot' }; },
  };
  const mtproto = {
    async publish() { throw new Error('not used'); },
    async forward() { throw new Error('not used'); },
    async listDialogs({ expectedOwnerUserId }) {
      listCalls.push(expectedOwnerUserId);
      return { ownerUserId: '777001', dialogs };
    },
  };
  const handler = createAdminHandler({
    authService, botIntegrationService, repository, config: CONFIG, mtproto, env: {},
  });

  async function invoke(method, url, { headers = {}, body } = {}) {
    const result = {};
    const req = { method, url, headers, body, resume() {} };
    const res = {
      writeHead(status, responseHeaders) { result.status = status; result.headers = responseHeaders; },
      end(content) { result.body = content; },
    };
    await handler(req, res);
    result.json = JSON.parse(result.body);
    return result;
  }

  const cookie = `__Host-panel_session=${secrets.sessionToken}; __Host-panel_csrf=${secrets.csrfToken}`;
  const authHeaders = {
    origin: ORIGIN, cookie, 'content-type': 'application/json', 'x-csrf-token': secrets.csrfToken,
  };

  // The stored choice is ordinary panel state: readable with the session alone.
  const empty = await invoke('GET', '/api/admin/owner-forward-destination', { headers: { cookie } });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { ok: true, destination: null });

  // The Owner's chat titles are not: no fresh Passkey, no Telegram call.
  const blocked = await invoke('GET', '/api/admin/owner-dialogs', { headers: { cookie } });
  assert.equal(blocked.status, 403);
  assert.deepEqual(blocked.json, { error: 'STEP_UP_REQUIRED' });
  assert.deepEqual(listCalls, []);

  stepUpFresh = true;
  const listed = await invoke('GET', '/api/admin/owner-dialogs', { headers: { cookie } });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.ownerUserId, '777001');
  // The review group is the source, never a target, and it is visible to the account.
  assert.deepEqual(listed.json.dialogs.map((entry) => entry.peerKey), [
    'channel:9998887776', 'self:777001', 'channel:31337',
  ]);
  assert.deepEqual(listed.json.source, {
    configured: true, chatId: '-1005897088460', title: 'Kir', peerKey: 'channel:5897088460', available: true,
  });
  assert.deepEqual(listCalls, ['777001']);

  const noCsrf = await invoke('POST', '/api/admin/owner-forward-destination', {
    headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' },
    body: { peerKey: 'channel:9998887776' },
  });
  assert.equal(noCsrf.status, 403);
  assert.equal(stored, null);

  const chosen = await invoke('POST', '/api/admin/owner-forward-destination', {
    headers: authHeaders, body: { peerKey: 'channel:9998887776' },
  });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.json.destination.peerKey, 'channel:9998887776');
  assert.equal(chosen.json.destination.chatType, 'channel');
  assert.equal(stored.peerKey, 'channel:9998887776');
  assert.equal(stored.changedBy, session.adminId);
  assert.equal(audits.at(-1).action, 'owner_forward.configure');

  // A peer that is not a live dialog, one the account cannot write to, and the review
  // group itself are refused instead of being stored.
  for (const [peerKey, code, status] of [
    ['channel:555', 'FORWARD_DESTINATION_NOT_FOUND', 404],
    ['channel:31337', 'FORWARD_DESTINATION_NOT_SENDABLE', 409],
    ['channel:5897088460', 'FORWARD_DESTINATION_NOT_FOUND', 404],
    ['channel:abc', 'FORWARD_DESTINATION_INVALID', 400],
  ]) {
    const refused = await invoke('POST', '/api/admin/owner-forward-destination', {
      headers: authHeaders, body: { peerKey },
    });
    assert.equal(refused.status, status, peerKey);
    assert.deepEqual(refused.json, { error: code });
  }
  assert.equal(stored.peerKey, 'channel:9998887776');

  const current = await invoke('GET', '/api/admin/owner-forward-destination', { headers: { cookie } });
  assert.equal(current.json.destination.peerKey, 'channel:9998887776');

  const wrongMethod = await invoke('GET', '/api/admin/owner-forward-destination/clear', { headers: { cookie } });
  assert.equal(wrongMethod.status, 405);

  const cleared = await invoke('POST', '/api/admin/owner-forward-destination/clear', {
    headers: authHeaders, body: {},
  });
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json, { ok: true, cleared: true });
  assert.equal(stored, null);
  assert.equal(audits.at(-1).action, 'owner_forward.clear');

  // A session that cannot be read, and a deployment without a usable executor, each
  // fail closed with one explicit code instead of a bare 500.
  async function listWith(handler) {
    const result = {};
    const req = {
      method: 'GET', url: '/api/admin/owner-dialogs', headers: { cookie }, resume() {},
    };
    const res = {
      writeHead(status) { result.status = status; },
      end(content) { result.body = content; },
    };
    await handler(req, res);
    result.json = JSON.parse(result.body);
    return result;
  }
  const unreadableSession = await listWith(createAdminHandler({
    authService, botIntegrationService, repository, config: CONFIG, env: {},
  }));
  assert.equal(unreadableSession.status, 502);
  assert.deepEqual(unreadableSession.json, { error: 'OWNER_DIALOGS_FAILED' });

  const noExecutor = await listWith(createAdminHandler({
    authService, botIntegrationService, repository, config: CONFIG,
    env: { TELEGRAM_API_ID: '12345678', TELEGRAM_API_HASH: 'not-a-hash' },
  }));
  assert.equal(noExecutor.status, 503);
  assert.deepEqual(noExecutor.json, { error: 'OWNER_FORWARD_UNAVAILABLE' });
});
