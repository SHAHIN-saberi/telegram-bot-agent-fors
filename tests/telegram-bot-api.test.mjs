import test from 'node:test';
import assert from 'node:assert/strict';
import { TelegramBotApi, TelegramBotApiError } from '../src/integrations/telegram-bot-api.mjs';

const TOKEN = '12345:abcdefgh_1234567890';
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

test('getMe calls only the fixed Telegram origin and returns non-secret bot identity', async () => {
  let request;
  const api = new TelegramBotApi({
    token: TOKEN,
    fetchImpl: async (url, options) => {
      request = { url: new URL(url), options };
      return jsonResponse({ ok: true, result: { id: 12345, is_bot: true, username: 'panel_test_bot' } });
    },
  });

  assert.deepEqual(await api.getMe(), { id: '12345', username: 'panel_test_bot', isBot: true });
  assert.equal(request.url.origin, 'https://api.telegram.org');
  assert.equal(request.url.pathname, `/bot${TOKEN}/getMe`);
  assert.equal(request.options.method, 'POST');
  assert.equal(request.options.headers['content-type'], 'application/json');
});

test('getChat and getChatMember normalize responses and validate IDs before network access', async () => {
  const requests = [];
  const api = new TelegramBotApi({
    token: TOKEN,
    fetchImpl: async (url, options) => {
      requests.push({ url: new URL(url), payload: JSON.parse(options.body) });
      if (requests.length === 1) return jsonResponse({ ok: true, result: { id: -10012, type: 'channel', title: 'Test', username: 'test_channel' } });
      return jsonResponse({ ok: true, result: { user: { id: 12345 }, status: 'administrator', can_post_messages: true } });
    },
  });

  assert.deepEqual(await api.getChat('-10012'), { id: '-10012', type: 'channel', title: 'Test', username: 'test_channel' });
  assert.deepEqual(await api.getChatMember('-10012', 12345), {
    userId: '12345', status: 'administrator', isMember: true, canPostMessages: true, canSendMessages: false,
  });
  assert.equal(requests[0].payload.chat_id, '-10012');
  assert.deepEqual(requests[1].payload, { chat_id: '-10012', user_id: 12345 });
  await assert.rejects(api.getChat('https://evil.example'), { code: 'CHAT_ID_INVALID' });
  assert.equal(requests.length, 2);
});

test('Bot API errors do not expose response text or the token-bearing URL', async () => {
  const api = new TelegramBotApi({
    token: TOKEN,
    fetchImpl: async () => jsonResponse({ ok: false, error_code: 403, description: `rejected ${TOKEN}` }, 403),
  });

  await assert.rejects(api.getMe(), (error) => {
    assert.ok(error instanceof TelegramBotApiError);
    assert.equal(error.code, 'TELEGRAM_REQUEST_REJECTED');
    assert.equal(error.status, 403);
    assert.equal(error.message.includes(TOKEN), false);
    assert.equal(Object.hasOwn(error, 'description'), false);
    return true;
  });
});

test('429 responses expose only a bounded retry-after value', async () => {
  const api = new TelegramBotApi({
    token: TOKEN,
    fetchImpl: async () => jsonResponse({ ok: false, error_code: 429, description: 'slow down', parameters: { retry_after: 12 } }, 429),
  });
  await assert.rejects(api.getMe(), (error) => {
    assert.equal(error.code, 'TELEGRAM_RATE_LIMITED');
    assert.equal(error.status, 429);
    assert.equal(error.retryAfterSeconds, 12);
    return true;
  });
});

test('oversized Telegram responses are cancelled before parsing', async () => {
  const api = new TelegramBotApi({
    token: TOKEN,
    fetchImpl: async () => new Response('x'.repeat(1_000_001), { status: 200 }),
  });
  await assert.rejects(api.getMe(), (error) => {
    assert.equal(error.code, 'TELEGRAM_RESPONSE_TOO_LARGE');
    assert.equal(error.message.includes(TOKEN), false);
    return true;
  });
});

test('Telegram timeout is bounded and reported without request details', async () => {
  const api = new TelegramBotApi({
    token: TOKEN,
    timeoutMs: 100,
    fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }),
  });

  await assert.rejects(api.getMe(), (error) => {
    assert.equal(error.code, 'TELEGRAM_TIMEOUT');
    assert.equal(error.message.includes(TOKEN), false);
    return true;
  });
});

test('invalid bot token is rejected before any network request', () => {
  assert.throws(() => new TelegramBotApi({ token: 'https://evil.example/bot' }), { code: 'BOT_TOKEN_INVALID' });
});
