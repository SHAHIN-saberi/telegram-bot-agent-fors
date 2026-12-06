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

test('menu methods use bounded fixed Bot API calls and verify returned message identity', async () => {
  const calls = [];
  const api = new TelegramBotApi({ token: TOKEN, fetchImpl: async (url, options) => {
    calls.push({ path: new URL(url).pathname.split('/').pop(), body: JSON.parse(options.body) });
    const result = calls.at(-1).path === 'answerCallbackQuery' ? true : { message_id: 42, chat: { id: 123 } };
    return jsonResponse({ ok: true, result });
  } });
  const buttons = [[{ text: 'ادامه', callbackData: 'consent:accept' }]];
  assert.deepEqual(await api.sendMenu({ chatId: '123', text: 'خوش آمدید', buttons }), { chatId: '123', messageId: '42' });
  assert.deepEqual(await api.editMenu({ chatId: '123', messageId: 42, text: 'راهنما', buttons }), { chatId: '123', messageId: '42' });
  await api.answerCallback('callback-1');
  assert.deepEqual(calls.map(c => c.path), ['sendMessage', 'editMessageText', 'answerCallbackQuery']);
  assert.deepEqual(calls[0].body.reply_markup.inline_keyboard[0][0], { text: 'ادامه', callback_data: 'consent:accept' });
  await assert.rejects(api.sendMenu({ chatId: '123', text: '', buttons }), { code: 'MESSAGE_TEXT_INVALID' });
  await assert.rejects(api.sendMenu({ chatId: '123', text: 'ok', buttons: [[{ text: 'x', callbackData: 'x'.repeat(65) }]] }), { code: 'KEYBOARD_INVALID' });
  await assert.rejects(api.editMenu({ chatId: '123', messageId: 0, text: 'ok' }), { code: 'MESSAGE_ID_INVALID' });
  assert.equal(calls.length, 3);
});

test('menu methods reject a response belonging to a different chat or message', async () => {
  const api = new TelegramBotApi({ token: TOKEN, fetchImpl: async () => jsonResponse({ ok: true, result: { message_id: 41, chat: { id: 999 } } }) });
  await assert.rejects(api.sendMenu({ chatId: '123', text: 'hello' }), { code: 'TELEGRAM_RESPONSE_INVALID' });
  await assert.rejects(api.editMenu({ chatId: '123', messageId: 42, text: 'hello' }), { code: 'TELEGRAM_RESPONSE_INVALID' });
});

test('copy methods parse Telegram MessageId objects and profile buttons are bounded', async () => {
  const calls = [];
  const api = new TelegramBotApi({ token: TOKEN, fetchImpl: async (url, options) => {
    const method = new URL(url).pathname.split('/').pop();
    calls.push({ method, body: JSON.parse(options.body) });
    const result = method === 'copyMessage' ? { message_id: 9 }
      : method === 'copyMessages' ? [{ message_id: 10 }, { message_id: 11 }]
        : { message_id: 12, chat: { id: 123 } };
    return jsonResponse({ ok: true, result });
  } });
  assert.equal((await api.copyMessage({ chatId: '123', fromChatId: '456', messageId: '1' })).messageId, '9');
  assert.deepEqual(await api.copyMessages({ chatId: '123', fromChatId: '456', messageIds: ['1', '2'] }), ['10', '11']);
  await api.sendMenu({ chatId: '123', text: 'review', buttons: [[{ text: 'profile', url: 'tg://user?id=456' }]] });
  assert.deepEqual(calls[2].body.reply_markup.inline_keyboard[0][0], { text: 'profile', url: 'tg://user?id=456' });
  await assert.rejects(api.sendMenu({ chatId: '123', text: 'bad', buttons: [[{ text: 'x', url: 'https://evil.example' }]] }), { code: 'KEYBOARD_INVALID' });
});

test('decision keyboards, replies and public profile links travel as bounded Bot API payloads', async () => {
  const calls = [];
  const api = new TelegramBotApi({ token: TOKEN, fetchImpl: async (url, options) => {
    const method = new URL(url).pathname.split('/').pop();
    calls.push({ method, body: JSON.parse(options.body) });
    const result = method === 'copyMessage' ? { message_id: 9 }
      : method === 'editMessageReplyMarkup' ? { message_id: 9, chat: { id: 123 } }
        : { message_id: 12, chat: { id: 123 } };
    return jsonResponse({ ok: true, result });
  } });
  const buttons = [
    [{ text: '✓ تأیید و ارسال به کانال', callbackData: 'd:approve:11111111-1111-4111-8111-111111111111' }],
    [
      { text: '👤 پروفایل فرستنده', url: 'tg://user?id=456' },
      { text: '🔗 لینک عمومی', url: 'https://t.me/alice' },
    ],
  ];
  await api.copyMessage({ chatId: '123', fromChatId: '456', messageId: '1', buttons });
  await api.sendMenu({ chatId: '123', text: 'card', buttons, replyToMessageId: '31' });
  await api.editMessageReplyMarkup({ chatId: '123', messageId: '9', buttons });
  assert.deepEqual(calls.map((call) => call.method), ['copyMessage', 'sendMessage', 'editMessageReplyMarkup']);
  assert.deepEqual(calls[0].body.reply_markup.inline_keyboard[1][1], {
    text: '🔗 لینک عمومی', url: 'https://t.me/alice',
  });
  assert.equal(calls[1].body.reply_to_message_id, 31);
  assert.equal(calls[2].body.message_id, 9);
  assert.deepEqual(calls[2].body.reply_markup.inline_keyboard[0][0], {
    text: '✓ تأیید و ارسال به کانال', callback_data: 'd:approve:11111111-1111-4111-8111-111111111111',
  });
  for (const url of [
    'https://t.me/evil.example/path',
    'https://telegram.me/alice',
    'tg://user?id=0',
    'https://t.me/al',
    'https://t.me/@alice',
  ]) {
    await assert.rejects(
      api.sendMenu({ chatId: '123', text: 'bad', buttons: [[{ text: 'x', url }]] }),
      { code: 'KEYBOARD_INVALID' },
      url,
    );
  }
});
