import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createTelegramWebhookRuntime } from './src/runtime/telegram-webhook-runtime.mjs';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const publicRoot = path.join(projectRoot, 'public');
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);

const securityHeaders = Object.freeze({
  'cache-control': 'no-store, max-age=0',
  'content-security-policy': [
    "default-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "object-src 'none'",
    "img-src 'self' data:",
    "style-src 'self'",
    "script-src 'self'",
    "connect-src 'self'",
  ].join('; '),
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

function send(res, status, contentType, body, extraHeaders = {}) {
  res.writeHead(status, {
    ...securityHeaders,
    'content-type': contentType,
    ...extraHeaders,
  });
  res.end(body);
}

function sendWebhookResponse(res, result) {
  const status = Number.isInteger(result?.status) && result.status >= 200 && result.status <= 599
    ? result.status
    : 500;
  const body = result?.body && typeof result.body === 'object' && !Array.isArray(result.body)
    ? result.body
    : { error: 'INTERNAL_ERROR' };
  const headers = result?.headers && typeof result.headers === 'object' ? result.headers : {};
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(body), headers);
}

export function createServer({ webhookHandler = null, adminAuthHandler = null, adminHandler = null } = {}) {
  if (webhookHandler !== null && typeof webhookHandler !== 'function') {
    throw new TypeError('webhookHandler must be a function or null');
  }
  if (adminAuthHandler !== null && typeof adminAuthHandler !== 'function') {
    throw new TypeError('adminAuthHandler must be a function or null');
  }
  if (adminHandler !== null && typeof adminHandler !== 'function') {
    throw new TypeError('adminHandler must be a function or null');
  }

  return createHttpServer(async (req, res) => {
    const method = req.method ?? 'GET';
    let pathname;
    try {
      const requestUrl = new URL(req.url ?? '/', 'http://localhost');
      pathname = decodeURIComponent(requestUrl.pathname);
    } catch {
      req.resume();
      send(res, 400, 'text/plain; charset=utf-8', 'Bad request');
      return;
    }

    if (pathname.startsWith('/api/auth/')) {
      if (adminAuthHandler) {
        try {
          await adminAuthHandler(req, res);
        } catch {
          req.resume();
          send(res, 503, 'application/json; charset=utf-8', JSON.stringify({ error: 'ADMIN_AUTH_UNAVAILABLE' }));
        }
      } else {
        req.resume();
        send(res, 503, 'application/json; charset=utf-8', JSON.stringify({ error: 'ADMIN_AUTH_UNAVAILABLE' }));
      }
      return;
    }

    if (pathname.startsWith('/api/admin/')) {
      if (adminHandler) {
        try {
          await adminHandler(req, res);
        } catch {
          req.resume();
          send(res, 503, 'application/json; charset=utf-8', JSON.stringify({ error: 'ADMIN_API_UNAVAILABLE' }));
        }
      } else {
        req.resume();
        send(res, 503, 'application/json; charset=utf-8', JSON.stringify({ error: 'ADMIN_API_UNAVAILABLE' }));
      }
      return;
    }

    if (pathname === '/webhooks/telegram' && webhookHandler) {
      if (method !== 'POST') {
        req.resume();
        send(res, 405, 'application/json; charset=utf-8', JSON.stringify({ error: 'METHOD_NOT_ALLOWED' }), {
          allow: 'POST',
        });
        return;
      }
      try {
        sendWebhookResponse(res, await webhookHandler(req));
      } catch {
        req.resume();
        send(res, 500, 'application/json; charset=utf-8', JSON.stringify({ error: 'INTERNAL_ERROR' }));
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      // Credential and write endpoints are intentionally absent unless an authenticated route is wired.
      req.resume();
      send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed', {
        allow: 'GET, HEAD',
      });
      return;
    }

    if (pathname === '/healthz') {
      send(res, 200, 'application/json; charset=utf-8', JSON.stringify({
        status: 'ok',
        mode: 'local-prototype',
      }));
      return;
    }

    const asset = assets.get(pathname);
    if (!asset) {
      send(res, 404, 'text/plain; charset=utf-8', 'Not found');
      return;
    }

    try {
      const [filename, contentType] = asset;
      const body = await readFile(path.join(publicRoot, filename));
      send(res, 200, contentType, method === 'HEAD' ? '' : body);
    } catch {
      // Keep filesystem details out of the response and logs.
      send(res, 500, 'text/plain; charset=utf-8', 'Unable to serve the local prototype');
    }
  });
}

async function startServer() {
  const port = Number.parseInt(process.env.PORT ?? '4173', 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('PORT must be a valid TCP port');
  }

  const webhookRuntime = await createTelegramWebhookRuntime();
  let adminRuntime = null;
  try {
    if (process.env.PANEL_ADMIN_AUTH_ENABLED === 'true') {
      const { createAdminAuthRuntime } = await import('./src/runtime/admin-auth-runtime.mjs');
      adminRuntime = await createAdminAuthRuntime();
    }
  } catch (error) {
    await webhookRuntime.close().catch(() => {});
    throw error;
  }
  const server = createServer({
    webhookHandler: webhookRuntime.handler,
    adminAuthHandler: adminRuntime?.handler ?? null,
    adminHandler: adminRuntime?.adminHandler ?? null,
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', resolve);
    });
  } catch (error) {
    await webhookRuntime.close().catch(() => {});
    await adminRuntime?.close().catch(() => {});
    throw error;
  }

  const shutdown = () => {
    server.close(() => {
      void webhookRuntime.close().catch(() => {});
      void adminRuntime?.close().catch(() => {});
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(`Admin panel server listening on 0.0.0.0:${port}`);
  if (adminRuntime) console.log('Admin-auth routes enabled by explicit local environment configuration.');
  if (webhookRuntime.enabled) console.log('Telegram webhook route enabled by explicit environment configuration.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await startServer();
}
