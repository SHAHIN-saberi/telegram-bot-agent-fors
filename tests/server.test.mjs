import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server.mjs';

async function withServer(fn, options = {}) {
  const server = createServer(options);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('serves the Persian private operations console with conservative headers', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(baseUrl);
    const html = await response.text();

    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html; charset=utf-8/);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
    assert.match(html, /<html lang="fa" dir="rtl">/);
    assert.match(html, /پنل عملیات خصوصی/);
    assert.match(html, /id="login-form"/);
    assert.match(html, /id="bootstrap-form"/);
    assert.match(html, /ثبت Passkey/);
    assert.match(html, /id="bot-token"[^>]*type="password"/);
    assert.match(html, /توکن فقط در Vault/);
    assert.doesNotMatch(html, /توکن واقعی را اینجا وارد نکنید/);

    const app = await fetch(`${baseUrl}/app.js`);
    const script = await app.text();
    assert.equal(app.status, 200);
    assert.doesNotMatch(script, /localStorage|sessionStorage/);
    assert.match(script, /credentials: 'same-origin'/);
  });
});

test('serves only explicitly listed static assets', async () => {
  await withServer(async (baseUrl) => {
    const css = await fetch(`${baseUrl}/styles.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);

    const missing = await fetch(`${baseUrl}/not-a-route`);
    assert.equal(missing.status, 404);

    const encodedTraversal = await fetch(`${baseUrl}/%2e%2e/server.mjs`);
    assert.equal(encodedTraversal.status, 404);
    assert.doesNotMatch(await encodedTraversal.text(), /createServer/);
  });
});

test('does not expose dotfiles or repository metadata', async () => {
  await withServer(async (baseUrl) => {
    for (const pathname of ['/.env', '/.git/config', '/package.json', '/server.mjs']) {
      const response = await fetch(`${baseUrl}${pathname}`);
      assert.equal(response.status, 404, `${pathname} must stay outside the public allowlist`);
    }
  });
});

test('auth and admin APIs fail closed when their secure runtime is not configured', async () => {
  await withServer(async (baseUrl) => {
    const session = await fetch(`${baseUrl}/api/auth/session`);
    assert.equal(session.status, 503);
    assert.deepEqual(await session.json(), { error: 'ADMIN_AUTH_UNAVAILABLE' });
    assert.match(session.headers.get('cache-control'), /no-store/);

    const post = await fetch(`${baseUrl}/api/admin/bot-token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'must-not-be-accepted-without-auth' }),
    });
    assert.equal(post.status, 503);
    assert.deepEqual(await post.json(), { error: 'ADMIN_API_UNAVAILABLE' });
  });
});

test('local health endpoint discloses only prototype status', async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/healthz`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: 'ok',
      mode: 'local-prototype',
    });
  });
});
