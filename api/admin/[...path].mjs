import { createAdminAuthRuntime } from '../../src/runtime/admin-auth-runtime.mjs';

let runtimePromise;

function sendUnavailable(res) {
  res.writeHead(503, {
    'cache-control': 'no-store, max-age=0',
    'content-type': 'application/json; charset=utf-8',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify({ error: 'ADMIN_API_UNAVAILABLE' }));
}

async function getRuntime() {
  runtimePromise ??= createAdminAuthRuntime();
  return runtimePromise;
}

export default async function adminApi(req, res) {
  try {
    const runtime = await getRuntime();
    await runtime.adminHandler(req, res);
  } catch {
    if (res.headersSent) return;
    if (typeof req.resume === 'function') req.resume();
    sendUnavailable(res);
  }
}

export const config = Object.freeze({ api: Object.freeze({ bodyParser: false }) });
