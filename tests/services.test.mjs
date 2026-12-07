import test from 'node:test';
import assert from 'node:assert/strict';
import { configureDestination } from '../src/services/destination-service.mjs';
import { ingestTelegramUpdate } from '../src/services/telegram-update-ingestion.mjs';

const SECRET = 'test_webhook_secret_1234567890';
const NOW = Date.parse('2026-12-01T12:00:00.000Z');
const actor = Object.freeze({
  adminId: '123e4567-e89b-42d3-a456-426614174000',
  authLevel: 'full',
  role: 'superadmin',
  active: true,
  stepUpVerifiedAt: new Date(NOW - 30_000).toISOString(),
});
const knownChannel = Object.freeze({
  chatId: '-100123',
  chatType: 'channel',
  title: 'Staging channel',
  evidenceUpdateTypes: ['channel_post'],
  active: true,
});

function createDestinationRepository({ record = knownChannel, failAudit = false } = {}) {
  const calls = { reads: 0, transactions: 0, destinations: [], audits: [] };
  const repository = {
    async getKnownChat(chatId) {
      calls.reads += 1;
      return record && String(record.chatId) === chatId ? { ...record } : null;
    },
    async transaction(work) {
      calls.transactions += 1;
      const pendingDestinations = [];
      const pendingAudits = [];
      const transaction = {
        async getKnownChat(chatId) {
          return record && String(record.chatId) === chatId ? { ...record } : null;
        },
        async upsertDestination(selection) { pendingDestinations.push(selection); },
        async appendAudit(event) {
          if (failAudit) throw new Error('test boundary failure');
          pendingAudits.push(event);
        },
      };
      const result = await work(transaction);
      calls.destinations.push(...pendingDestinations);
      calls.audits.push(...pendingAudits);
      return result;
    },
  };
  return { repository, calls };
}

function createTelegramStub({ canPostMessages = true } = {}) {
  const calls = [];
  return {
    calls,
    async getChat(chatId) {
      calls.push(['getChat', chatId]);
      return { id: chatId, type: 'channel', title: 'Staging channel' };
    },
    async getChatMember(chatId, userId) {
      calls.push(['getChatMember', chatId, userId]);
      return { userId: '12345', status: 'administrator', canPostMessages };
    },
  };
}

test('destination service verifies with Telegram then writes binding and audit atomically', async () => {
  const { repository, calls } = createDestinationRepository();
  const telegram = createTelegramStub();
  const result = await configureDestination({
    actor,
    environment: 'staging',
    purpose: 'publish',
    chatId: '-100123',
    expectedBotUserId: '12345',
    telegram,
    repository,
    now: () => new Date(NOW),
  });

  assert.equal(result.chatId, '-100123');
  assert.equal(result.purpose, 'publish');
  assert.deepEqual(telegram.calls, [
    ['getChat', '-100123'],
    ['getChatMember', '-100123', '12345'],
  ]);
  assert.equal(calls.destinations.length, 1);
  assert.equal(calls.audits.length, 1);
  assert.equal(result.changedBy, actor.adminId);
  assert.equal(calls.audits[0].actorAdminId, actor.adminId);
  assert.equal(calls.audits[0].metadata.chatId, '-100123');
  // The selection handed to the repository carries the send-as peer the
  // publisher needs; the channel has no username, so it is the bare channel id.
  assert.equal(calls.destinations[0].mtprotoPeerId, '123');
  assert.equal(calls.destinations[0].sendAsVerifiedAt, new Date(NOW).toISOString());
});

test('destination service rejects incomplete sessions before database or Telegram access', async () => {
  for (const invalidActor of [
    { ...actor, adminId: undefined, id: actor.adminId },
    { ...actor, adminId: 'not-a-uuid' },
    { ...actor, authLevel: 'enrollment' },
  ]) {
    const { repository, calls } = createDestinationRepository();
    const telegram = createTelegramStub();
    await assert.rejects(configureDestination({
      actor: invalidActor, environment: 'staging', purpose: 'publish', chatId: '-100123',
      expectedBotUserId: '12345', telegram, repository, now: () => new Date(NOW),
    }), { code: 'ADMIN_FORBIDDEN' });
    assert.equal(calls.reads, 0);
    assert.equal(telegram.calls.length, 0);
  }
});

test('destination service refuses before lookup for missing or stale step-up', async () => {
  const { repository, calls } = createDestinationRepository();
  const telegram = createTelegramStub();
  await assert.rejects(configureDestination({
    actor: { ...actor, stepUpVerifiedAt: new Date(NOW - 6 * 60_000).toISOString() },
    environment: 'staging', purpose: 'publish', chatId: '-100123',
    expectedBotUserId: '12345', telegram, repository, now: () => new Date(NOW),
  }), { code: 'STEP_UP_REQUIRED' });
  assert.equal(calls.reads, 0);
  assert.equal(telegram.calls.length, 0);
});

test('destination service does not query Telegram for an unregistered chat', async () => {
  const { repository, calls } = createDestinationRepository({ record: null });
  const telegram = createTelegramStub();
  await assert.rejects(configureDestination({
    actor, environment: 'staging', purpose: 'publish', chatId: '-100123',
    expectedBotUserId: '12345', telegram, repository, now: () => new Date(NOW),
  }), { code: 'CHAT_NOT_KNOWN' });
  assert.equal(telegram.calls.length, 0);
  assert.equal(calls.transactions, 0);
});

test('an unknown chat caused by a blind webhook registration is reported as such', async () => {
  const request = (getWebhookInfo) => {
    const { repository, calls } = createDestinationRepository({ record: null });
    const telegram = { ...createTelegramStub(), getWebhookInfo };
    return configureDestination({
      actor, environment: 'staging', purpose: 'publish', chatId: '-100123',
      expectedBotUserId: '12345', telegram, repository, now: () => new Date(NOW),
    }).then(() => ({ code: null, calls }), (error) => ({ code: error.code, calls }));
  };

  // The registration the panel made before the discovery types existed: Telegram drops
  // my_chat_member, so re-adding the bot can never make this chat known.
  const blind = await request(async () => ({ allowedUpdates: ['message', 'channel_post', 'callback_query'] }));
  assert.equal(blind.code, 'CHAT_DISCOVERY_DISABLED');
  assert.equal(blind.calls.transactions, 0);

  // Telegram's default set, an up-to-date list, and an unreadable registration all keep
  // the plain "unknown chat" answer: only the registration is to blame when it is known.
  for (const getWebhookInfo of [
    async () => ({ allowedUpdates: null }),
    async () => ({ allowedUpdates: ['message', 'callback_query', 'channel_post', 'my_chat_member', 'chat_member'] }),
    async () => { throw new Error('telegram unavailable'); },
  ]) {
    const outcome = await request(getWebhookInfo);
    assert.equal(outcome.code, 'CHAT_NOT_KNOWN');
    assert.equal(outcome.calls.transactions, 0);
  }
});

test('destination service makes no binding if Telegram rights or audit transaction fail', async () => {
  const noRights = createTelegramStub({ canPostMessages: false });
  const first = createDestinationRepository();
  await assert.rejects(configureDestination({
    actor, environment: 'staging', purpose: 'publish', chatId: '-100123',
    expectedBotUserId: '12345', telegram: noRights, repository: first.repository, now: () => new Date(NOW),
  }), { code: 'BOT_CANNOT_POST' });
  assert.equal(first.calls.destinations.length, 0);

  const failingAudit = createDestinationRepository({ failAudit: true });
  await assert.rejects(configureDestination({
    actor, environment: 'staging', purpose: 'publish', chatId: '-100123',
    expectedBotUserId: '12345', telegram: createTelegramStub(), repository: failingAudit.repository, now: () => new Date(NOW),
  }), /test boundary failure/);
  assert.equal(failingAudit.calls.destinations.length, 0);
  assert.equal(failingAudit.calls.audits.length, 0);
});

function createIngestionRepository() {
  const state = { updates: new Map(), chats: new Map(), processed: [] };
  const repository = {
    async transaction(work) {
      const pendingUpdates = new Map();
      const pendingChats = new Map();
      const pendingProcessed = [];
      const transaction = {
        async insertUpdateOnce(row) {
          if (state.updates.has(row.updateId) || pendingUpdates.has(row.updateId)) return false;
          pendingUpdates.set(row.updateId, row);
          return true;
        },
        async upsertKnownChat(chat) { pendingChats.set(chat.chatId, chat); },
        async markUpdateProcessed(updateId, at) { pendingProcessed.push({ updateId, at }); },
      };
      const result = await work(transaction);
      for (const [id, row] of pendingUpdates) state.updates.set(id, row);
      for (const [id, chat] of pendingChats) state.chats.set(id, chat);
      state.processed.push(...pendingProcessed);
      return result;
    },
  };
  return { repository, state };
}

test('ingestion authenticates, deduplicates and stores only a hash plus minimal chat metadata', async () => {
  const { repository, state } = createIngestionRepository();
  const update = {
    update_id: 88,
    channel_post: {
      chat: { id: -100123, type: 'channel', title: 'Staging channel' },
      message_id: 42,
      text: 'This private message body must not be stored.',
    },
  };
  const first = await ingestTelegramUpdate({
    receivedSecret: SECRET, expectedSecret: SECRET, update, repository, now: () => new Date(NOW),
  });
  const duplicate = await ingestTelegramUpdate({
    receivedSecret: SECRET, expectedSecret: SECRET, update, repository, now: () => new Date(NOW),
  });

  assert.deepEqual(first, { accepted: true, duplicate: false, knownChat: true });
  assert.deepEqual(duplicate, { accepted: true, duplicate: true, knownChat: false });
  assert.equal(state.updates.size, 1);
  assert.equal(state.processed.length, 1);
  assert.equal(state.chats.get('-100123').chatType, 'channel');
  assert.equal(state.chats.get('-100123').botStatus, null);
  const storedUpdate = state.updates.get('88');
  assert.equal(storedUpdate.payloadSha256.length, 32);
  assert.equal(Object.hasOwn(storedUpdate, 'payload'), false);
  assert.equal(JSON.stringify(storedUpdate).includes('private message body'), false);
});

test('ingestion rejects invalid webhook secret before opening a database transaction', async () => {
  const { repository, state } = createIngestionRepository();
  await assert.rejects(ingestTelegramUpdate({
    receivedSecret: 'wrong', expectedSecret: SECRET, update: {}, repository,
  }), { code: 'WEBHOOK_UNAUTHORIZED' });
  assert.equal(state.updates.size, 0);
});

test('ingestion records non-chat updates without inventing a known destination', async () => {
  const { repository, state } = createIngestionRepository();
  const result = await ingestTelegramUpdate({
    receivedSecret: SECRET,
    expectedSecret: SECRET,
    update: { update_id: 89, message: { message_id: 3, chat: { id: 999, type: 'private' } } },
    repository,
    now: () => new Date(NOW),
  });
  assert.deepEqual(result, { accepted: true, duplicate: false, knownChat: false });
  assert.equal(state.chats.size, 0);
  assert.equal(state.updates.size, 1);
});

test('ingestion rejects oversized and ambiguous update objects', async () => {
  const { repository, state } = createIngestionRepository();
  await assert.rejects(ingestTelegramUpdate({
    receivedSecret: SECRET,
    expectedSecret: SECRET,
    update: { update_id: 90, channel_post: { text: 'x'.repeat(1_000_100) } },
    repository,
  }), { code: 'TELEGRAM_UPDATE_TOO_LARGE' });
  await assert.rejects(ingestTelegramUpdate({
    receivedSecret: SECRET,
    expectedSecret: SECRET,
    update: { update_id: 91, message: {}, callback_query: {} },
    repository,
  }), { code: 'INVALID_TELEGRAM_UPDATE' });
  assert.equal(state.updates.size, 0);
});
