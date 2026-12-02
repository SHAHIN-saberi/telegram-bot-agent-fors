import test from 'node:test';
import assert from 'node:assert/strict';
import { createAdminHandler } from '../src/http/admin-routes.mjs';
import { hashCsrfToken, hashSessionToken } from '../src/security/admin-auth.mjs';
import { createSessionSecrets } from '../src/security/admin-auth.mjs';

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
  const telegramFactory = (token) => ({
    async setWebhook(input) {
      telegramCalls.push({ method: 'setWebhook', token, input });
      return true;
    },
    async deleteWebhook(input) {
      telegramCalls.push({ method: 'deleteWebhook', token, input });
      return true;
    },
    async getWebhookInfo() {
      telegramCalls.push({ method: 'getWebhookInfo', token });
      return { url: `${ORIGIN}/webhooks/telegram`, pendingUpdateCount: 0, lastErrorMessage: null };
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
  assert.deepEqual(setCalls[0].input.allowedUpdates, ['message', 'channel_post', 'callback_query']);
  assert.equal(audits[0].action, 'webhook.enable');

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
