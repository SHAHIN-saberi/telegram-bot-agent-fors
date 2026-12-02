import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import adminAuth, { config as authConfig } from '../api/auth/[...path].mjs';
import adminApi, { config as adminConfig } from '../api/admin/[...path].mjs';

test('Vercel deployment pins Frankfurt and packages the Supabase TLS root CA with every function', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.ok(Object.hasOwn(config, 'framework'));
  assert.equal(config.framework, null, 'disable Node framework auto-detection so api functions and static files are built');
  assert.equal(config.outputDirectory, 'public');
  assert.deepEqual(config.regions, ['fra1']);
  assert.equal(config.functions['api/**/*.mjs'].includeFiles, 'db/supabase-prod-ca-2021.crt');
});

test('Vercel admin functions disable automatic JSON body parsing and fail closed without runtime secrets', async () => {
  assert.equal(authConfig.api.bodyParser, false);
  assert.equal(adminConfig.api.bodyParser, false);
  const names = ['PANEL_BASE_URL', 'WEBAUTHN_RP_ID', 'PANEL_BOOTSTRAP_KEY', 'AUTH_RATE_LIMIT_SECRET', 'DATABASE_URL'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];

  async function invoke(fn, url) {
    const result = {};
    const req = { method: 'GET', url, headers: {}, resume() {} };
    const res = {
      headersSent: false,
      writeHead(status, headers) { result.status = status; result.headers = headers; },
      end(body) { result.body = body; },
    };
    await fn(req, res);
    return result;
  }

  try {
    const authResponse = await invoke(adminAuth, '/api/auth/session');
    assert.equal(authResponse.status, 503);
    assert.deepEqual(JSON.parse(authResponse.body), { error: 'ADMIN_AUTH_UNAVAILABLE' });
    const adminResponse = await invoke(adminApi, '/api/admin/bot-token');
    assert.equal(adminResponse.status, 503);
    assert.deepEqual(JSON.parse(adminResponse.body), { error: 'ADMIN_API_UNAVAILABLE' });
    assert.doesNotMatch(authResponse.body + adminResponse.body, /DATABASE_URL|secret|token/i);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('nested passkey endpoints are explicit Vercel functions using the shared handler with raw bodies', async () => {
  for (const ceremony of ['registration', 'authentication', 'step-up']) {
    for (const operation of ['options', 'verify']) {
      const endpoint = await import(`../api/auth/passkeys/${ceremony}/${operation}.mjs`);
      assert.equal(endpoint.default, adminAuth);
      assert.equal(endpoint.config.api.bodyParser, false);
    }
  }
});

test('nested bot disconnect route uses the same authenticated admin handler', async () => {
  const endpoint = await import('../api/admin/bot-token/disconnect.mjs');
  assert.equal(endpoint.default, adminApi);
  assert.equal(endpoint.config.api.bodyParser, false);
});

test('multi-segment /api/admin paths are rewritten to the admin catch-all function', async () => {
  const config = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url), 'utf8'));
  assert.ok(
    config.rewrites.some((rule) => rule.source === '/api/admin/:path*' && rule.destination === '/api/admin/[...path]'),
    'plain Vercel catch-alls match only one segment; nested admin paths (qr/start, webhook/enable, …) need this rewrite',
  );
  assert.ok(
    !config.rewrites.some((rule) => rule.source === '/api/:path*'),
    'a blanket /api rewrite diverts EVERY api path (session, login, cron, webhook) to the nonexistent api/[...path] function and 404s the whole API',
  );
});

test('existing explicit nested admin endpoints re-export the shared handler', async () => {
  // NOTE: do not add more explicit function files casually — the Hobby plan
  // caps serverless functions per deployment (build error
  // exceeded_serverless_functions_per_deployment). Multi-segment routing is
  // covered by the /api/:path* rewrite asserted above.
  for (const path of ['api/admin/bot-token/disconnect.mjs', 'api/admin/submission-decision.mjs']) {
    const endpoint = await import(`../${path}`);
    assert.equal(endpoint.default, adminApi, `${path} must serve through the shared admin handler`);
    assert.equal(endpoint.config.api.bodyParser, false, path);
  }
});
