import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../server.mjs';
import { createTelegramWebhookHandler } from '../src/http/telegram-webhook.mjs';
import {
  createTelegramWebhookRuntime,
  readWebhookHealth,
  toPublicWebhookHealth,
} from '../src/runtime/telegram-webhook-runtime.mjs';
import { createTelegramWebhookSecret } from '../src/security/webhook-secret.mjs';

async function withServer(handler, fn) {
  const server = createServer({ webhookHandler: handler });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

function makeRepository() {
  const updates = new Set();
  const storedChats = [];
  const processed = [];
  let transactionCount = 0;
  const repository = {
    async transaction(work) {
      transactionCount += 1;
      return work({
        async insertUpdateOnce({ updateId, updateType, payloadSha256 }) {
          assert.equal(typeof updateId, 'string');
          assert.equal(typeof updateType, 'string');
          assert.equal(payloadSha256.length, 32);
          if (updates.has(updateId)) return false;
          updates.add(updateId);
          return true;
        },
        async upsertKnownChat(record) { storedChats.push(record); },
        async markUpdateProcessed(updateId, at) { processed.push({ updateId, at }); },
      });
    },
  };
  return { repository, storedChats, processed, get transactionCount() { return transactionCount; } };
}

const update = {
  update_id: 80_001,
  channel_post: {
    message_id: 15,
    date: 1_765_000_000,
    text: 'private message body must not be stored',
    chat: { id: -100_987_654_321, type: 'channel', title: 'QA channel', username: 'qa_channel' },
  },
};

test('webhook endpoint authenticates, bounds/parses JSON and returns duplicate-safe acknowledgements', async () => {
  const expectedSecret = createTelegramWebhookSecret();
  const fake = makeRepository();
  const handler = createTelegramWebhookHandler({
    expectedSecret,
    repository: fake.repository,
    now: () => new Date('2026-12-01T10:00:00.000Z'),
  });

  await withServer(handler, async (baseUrl) => {
    const headers = {
      'content-type': 'application/json',
      'x-telegram-bot-api-secret-token': expectedSecret,
    };
    const first = await fetch(`${baseUrl}/webhooks/telegram`, {
      method: 'POST', headers, body: JSON.stringify(update),
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: true, duplicate: false });
    assert.equal(first.headers.get('cache-control'), 'no-store, max-age=0');

    const second = await fetch(`${baseUrl}/webhooks/telegram`, {
      method: 'POST', headers, body: JSON.stringify(update),
    });
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), { ok: true, duplicate: true });
  });

  assert.equal(fake.transactionCount, 2);
  assert.equal(fake.storedChats.length, 1);
  assert.deepEqual(fake.storedChats[0], {
    chatId: '-100987654321',
    chatType: 'channel',
    title: 'QA channel',
    username: 'qa_channel',
    evidenceUpdateTypes: ['channel_post'],
    botStatus: null,
    canPostMessages: false,
    lastSeenUpdateId: '80001',
    lastSeenAt: '2026-12-01T10:00:00.000Z',
    active: true,
  });
  assert.equal(fake.processed.length, 1);
  assert.equal(Object.hasOwn(fake.storedChats[0], 'text'), false);
});

test('webhook rejects wrong secret before opening storage transaction', async () => {
  const expectedSecret = createTelegramWebhookSecret();
  const fake = makeRepository();
  const handler = createTelegramWebhookHandler({ expectedSecret, repository: fake.repository });

  await withServer(handler, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/webhooks/telegram`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': 'wrong-secret',
      },
      body: JSON.stringify(update),
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'WEBHOOK_UNAUTHORIZED' });
  });
  assert.equal(fake.transactionCount, 0);
});

test('webhook rejects wrong content type, malformed JSON and oversize bodies without leaking data', async () => {
  const expectedSecret = createTelegramWebhookSecret();
  const fake = makeRepository();
  const handler = createTelegramWebhookHandler({ expectedSecret, repository: fake.repository });

  await withServer(handler, async (baseUrl) => {
    const secretHeader = { 'x-telegram-bot-api-secret-token': expectedSecret };
    const wrongType = await fetch(`${baseUrl}/webhooks/telegram`, {
      method: 'POST', headers: { ...secretHeader, 'content-type': 'text/plain' }, body: '{}',
    });
    assert.equal(wrongType.status, 415);

    const malformed = await fetch(`${baseUrl}/webhooks/telegram`, {
      method: 'POST', headers: { ...secretHeader, 'content-type': 'application/json' }, body: '{not json',
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(await malformed.json(), { error: 'INVALID_TELEGRAM_UPDATE' });

    const tooLarge = await fetch(`${baseUrl}/webhooks/telegram`, {
      method: 'POST', headers: { ...secretHeader, 'content-type': 'application/json' }, body: ' '.repeat(1_000_001),
    });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual(await tooLarge.json(), { error: 'TELEGRAM_UPDATE_TOO_LARGE' });
  });
  assert.equal(fake.transactionCount, 0);
});

test('runtime leaves webhook disabled by default and refuses incomplete secret configuration', async () => {
  for (const env of [{}, { TELEGRAM_WEBHOOK_ENABLED: 'false' }, { TELEGRAM_WEBHOOK_ENABLED: '0' }]) {
    const disabled = await createTelegramWebhookRuntime(env);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.handler, null);
    assert.deepEqual(await disabled.health(), {
      enabled: false,
      registered: false,
      pendingUpdateCount: null,
      liveState: 'disabled',
    });
    await disabled.close();
  }

  // Every explicit truthy spelling is accepted and reaches the secret check,
  // which is where a flag-only environment stops.
  for (const flag of ['true', '1', 'TRUE', ' yes ', 'on']) {
    await assert.rejects(createTelegramWebhookRuntime({ TELEGRAM_WEBHOOK_ENABLED: flag }), {
      code: 'WEBHOOK_CONFIGURATION_INVALID',
    }, `flag ${flag} must enable the runtime`);
  }
});

test('public webhook probe exposes liveness only, never the Telegram queue state', () => {
  assert.deepEqual(toPublicWebhookHealth({
    enabled: true, registered: true, pendingUpdateCount: 42, discoveryOk: true, liveState: 'ok',
  }), { enabled: true, liveState: 'ok' });
  assert.deepEqual(toPublicWebhookHealth({
    enabled: false, registered: false, pendingUpdateCount: null, liveState: 'disabled',
  }), { enabled: false, liveState: 'disabled' });
  assert.deepEqual(toPublicWebhookHealth({ enabled: true, liveState: 'unavailable' }), {
    enabled: true, liveState: 'unavailable',
  });
  for (const unexpected of [undefined, null, {}, { enabled: 'true', liveState: 7 }]) {
    assert.deepEqual(toPublicWebhookHealth(unexpected), { enabled: false, liveState: 'unknown' });
  }
});

test('health snapshot flags a registration that cannot deliver chat-discovery events', async () => {
  const healthWith = (info) => readWebhookHealth({
    repository: { async getActiveBotToken() { return '123456:token'; } },
    telegramFactory: () => ({ async getWebhookInfo() { return info; } }),
  });

  const blind = await healthWith({
    url: 'https://panel.example/webhooks/telegram', pendingUpdateCount: 0,
    allowedUpdates: ['message', 'channel_post', 'callback_query'],
  });
  assert.equal(blind.registered, true);
  assert.equal(blind.discoveryOk, false);
  // Alive, but degraded: monitoring sees the state, not which types are missing.
  assert.deepEqual(toPublicWebhookHealth(blind), { enabled: true, liveState: 'discovery_blocked' });

  const current = await healthWith({
    url: 'https://panel.example/webhooks/telegram', pendingUpdateCount: 0,
    allowedUpdates: ['message', 'callback_query', 'channel_post', 'my_chat_member', 'chat_member'],
  });
  assert.equal(current.discoveryOk, true);
  assert.deepEqual(toPublicWebhookHealth(current), { enabled: true, liveState: 'ok' });

  const byDefault = await healthWith({ url: 'https://panel.example/webhooks/telegram', pendingUpdateCount: 0 });
  assert.equal(byDefault.discoveryOk, true);
  assert.deepEqual(toPublicWebhookHealth(byDefault), { enabled: true, liveState: 'ok' });
});

test('webhook route returns Allow for unsupported methods', async () => {
  const expectedSecret = createTelegramWebhookSecret();
  const fake = makeRepository();
  const handler = createTelegramWebhookHandler({ expectedSecret, repository: fake.repository });
  await withServer(handler, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/webhooks/telegram`);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  });
});
