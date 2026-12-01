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
