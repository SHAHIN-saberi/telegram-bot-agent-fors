import { createTelegramWebhookRuntime } from '../../src/runtime/telegram-webhook-runtime.mjs';

const responseHeaders = Object.freeze({
  'cache-control': 'no-store, max-age=0',
  'content-type': 'application/json; charset=utf-8',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
});

let runtimePromise;

function respond(res, status, body, headers = {}) {
  res.writeHead(status, { ...responseHeaders, ...headers });
  res.end(JSON.stringify(body));
}

async function getRuntime() {
  runtimePromise ??= createTelegramWebhookRuntime();
  return runtimePromise;
}

export default async function telegramWebhook(req, res) {
  if (req.method !== 'POST') {
    if (typeof req.resume === 'function') req.resume();
    respond(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
    return;
  }

  try {
    const runtime = await getRuntime();
    if (!runtime.handler) {
      if (typeof req.resume === 'function') req.resume();
      respond(res, 503, { error: 'WEBHOOK_NOT_CONFIGURED' });
      return;
    }
    const result = await runtime.handler(req);
    const status = Number.isInteger(result?.status) && result.status >= 200 && result.status <= 599
      ? result.status
      : 500;
    const body = result?.body && typeof result.body === 'object' && !Array.isArray(result.body)
      ? result.body
      : { error: 'INTERNAL_ERROR' };
    respond(res, status, body, result?.headers ?? {});
  } catch {
    if (typeof req.resume === 'function') req.resume();
    respond(res, 503, { error: 'WEBHOOK_UNAVAILABLE' });
  }
}

// Telegram's JSON body is streamed to the bounded parser rather than pre-buffered by the platform.
export const config = Object.freeze({ api: Object.freeze({ bodyParser: false }) });
