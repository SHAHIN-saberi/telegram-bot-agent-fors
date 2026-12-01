import { createAdminAuthRuntime } from '../../src/runtime/admin-auth-runtime.mjs';

let runtimePromise;

function sendUnavailable(res) {
  res.writeHead(503, {
    'cache-control': 'no-store, max-age=0',
    'content-type': 'application/json; charset=utf-8',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify({ error: 'ADMIN_AUTH_UNAVAILABLE' }));
}

async function getRuntime() {
  runtimePromise ??= createAdminAuthRuntime();
  return runtimePromise;
}

export default async function adminAuth(req, res) {
  try {
    const runtime = await getRuntime();
    await runtime.handler(req, res);
  } catch {
    if (res.headersSent) return;
    if (typeof req.resume === 'function') req.resume();
    sendUnavailable(res);
  }
}

// Keep credentials and WebAuthn payloads out of Vercel's automatic JSON body parser.
export const config = Object.freeze({ api: Object.freeze({ bodyParser: false }) });
