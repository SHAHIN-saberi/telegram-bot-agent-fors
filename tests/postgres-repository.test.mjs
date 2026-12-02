import test from 'node:test';
import assert from 'node:assert/strict';
import { ApplicationError } from '../src/domain/errors.mjs';
import {
  validatePostgresConnectionString,
  PostgresRepository,
} from '../src/repositories/postgres-repository.mjs';

const ADMIN_ID = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
const HASH = Buffer.alloc(32, 7);
const CHAT_ROW = {
  chat_id: '-100123',
  chat_type: 'channel',
  title: 'Example',
  username: 'example_channel',
  evidence_update_types: ['channel_post', 'my_chat_member'],
  bot_status: 'administrator',
  can_post_messages: true,
  last_seen_update_id: '25',
  last_seen_at: new Date('2026-12-01T10:00:00.000Z'),
  active: true,
};

function normalizeSql(sql) {
  return sql.replace(/\s+/g, ' ').trim().toLowerCase();
}

function makePool({ onClientQuery = async () => ({ rowCount: 1, rows: [] }), onPoolQuery = async () => ({ rowCount: 1, rows: [] }) } = {}) {
  const clientCalls = [];
  const poolCalls = [];
  const releases = [];
  const client = {
    async query(sql, parameters = []) {
      clientCalls.push({ sql: normalizeSql(sql), parameters });
      return onClientQuery(sql, parameters, clientCalls.length);
    },
    release(error) {
      releases.push(error ?? null);
    },
  };
  const pool = {
    async connect() { return client; },
    async query(sql, parameters = []) {
      poolCalls.push({ sql: normalizeSql(sql), parameters });
      return onPoolQuery(sql, parameters);
    },
    async end() {},
  };
  return { pool, clientCalls, poolCalls, releases };
}

test('Postgres URL requires a PostgreSQL scheme and enforces certificate-verified TLS', () => {
  assert.equal(validatePostgresConnectionString(
    'postgresql://panel_user:password%21@db.example.test:5432/telegram?sslmode=require',
  ), true);
  assert.throws(() => validatePostgresConnectionString('https://db.example.test'), {
    code: 'DATABASE_CONFIGURATION_INVALID',
  });
  assert.throws(() => validatePostgresConnectionString(
    'postgres://panel:secret@db.example.test/app?sslmode=disable',
  ), { code: 'DATABASE_TLS_REQUIRED' });
});

test('an absent active Vault token is returned as null through the constrained accessor', async () => {
  const { pool, poolCalls } = makePool({
    onPoolQuery: async () => ({ rowCount: 1, rows: [{ decrypted_secret: null }] }),
  });
  const repository = new PostgresRepository({ pool });
  assert.equal(await repository.getActiveBotToken(), null);
  assert.match(poolCalls[0].sql, /select app_private.get_active_bot_vault_secret\(\) as decrypted_secret/);
});

test('transaction commits ingestion writes in order and preserves Telegram IDs as exact strings', async () => {
  const { pool, clientCalls, releases } = makePool({
    onClientQuery: async (sql) => {
      const normalized = normalizeSql(sql);
      if (normalized.startsWith('insert into app_private.telegram_updates')) {
        return { rowCount: 1, rows: [{ update_id: '25' }] };
      }
      if (normalized.startsWith('insert into app_private.known_chats')) {
        return { rowCount: 1, rows: [{ chat_id: '-100123' }] };
      }
      if (normalized.startsWith('update app_private.telegram_updates')) {
        return { rowCount: 1, rows: [{ update_id: '25' }] };
      }
      return { rowCount: 1, rows: [] };
    },
  });
  const repository = new PostgresRepository({ pool });

  const result = await repository.transaction(async (transaction) => {
    assert.equal(await transaction.insertUpdateOnce({
      updateId: '25',
      updateType: 'channel_post',
      payloadSha256: HASH,
      receivedAt: '2026-12-01T10:00:00.000Z',
    }), true);
    await transaction.upsertKnownChat({
      chatId: '-100123',
      chatType: 'channel',
      title: 'Example',
      username: 'example_channel',
      evidenceUpdateTypes: ['channel_post'],
      botStatus: null,
      canPostMessages: false,
      lastSeenUpdateId: '25',
      lastSeenAt: '2026-12-01T10:00:00.000Z',
      active: true,
    });
    await transaction.markUpdateProcessed('25', '2026-12-01T10:00:00.000Z');
    return 'committed';
  });

  assert.equal(result, 'committed');
  assert.deepEqual(clientCalls.map(({ sql }) => sql.split(' ')[0]), ['begin', 'insert', 'insert', 'update', 'commit']);
  const updateInsert = clientCalls[1];
  assert.match(updateInsert.sql, /on conflict \(update_id\) do nothing/);
  assert.equal(updateInsert.parameters[0], '25');
  assert.equal(updateInsert.parameters[2], HASH);
  const chatInsert = clientCalls[2];
  assert.equal(chatInsert.parameters[0], '-100123');
  assert.deepEqual(chatInsert.parameters[4], ['channel_post']);
  assert.equal(clientCalls.at(-1).sql, 'commit');
  assert.deepEqual(releases, [null]);
});

test('duplicate Telegram update is represented by INSERT ON CONFLICT DO NOTHING', async () => {
  const { pool, clientCalls } = makePool({
    onClientQuery: async (sql) => normalizeSql(sql).startsWith('insert into app_private.telegram_updates')
      ? { rowCount: 0, rows: [] }
      : { rowCount: 1, rows: [] },
  });
  const repository = new PostgresRepository({ pool });
  const duplicate = await repository.transaction((transaction) => transaction.insertUpdateOnce({
    updateId: '25', updateType: 'channel_post', payloadSha256: HASH, receivedAt: new Date(),
  }));
  assert.equal(duplicate, false);
  assert.equal(clientCalls.at(-1).sql, 'commit');
});

test('transaction rolls back and returns a sanitized storage error when Postgres fails', async () => {
  const { pool, clientCalls, releases } = makePool({
    onClientQuery: async (sql) => {
      if (normalizeSql(sql).startsWith('insert into app_private.telegram_updates')) {
        throw new Error('postgres://panel:secret@db.example.test/app');
      }
      return { rowCount: 1, rows: [] };
    },
  });
  const repository = new PostgresRepository({ pool });
  await assert.rejects(repository.transaction((transaction) => transaction.insertUpdateOnce({
    updateId: '25', updateType: 'channel_post', payloadSha256: HASH, receivedAt: new Date(),
  })), (error) => {
    assert.ok(error instanceof ApplicationError);
    assert.equal(error.code, 'STORAGE_UNAVAILABLE');
    assert.equal(error.message.includes('secret'), false);
    return true;
  });
  assert.equal(clientCalls.at(-1).sql, 'rollback');
  assert.deepEqual(releases, [null]);
});

test('known-chat reads map PostgreSQL bigint values without precision loss', async () => {
  const { pool, poolCalls } = makePool({ onPoolQuery: async () => ({ rowCount: 1, rows: [CHAT_ROW] }) });
  const repository = new PostgresRepository({ pool });
  const chat = await repository.getKnownChat('-100123');
  assert.deepEqual(chat, {
    chatId: '-100123',
    chatType: 'channel',
    title: 'Example',
    username: 'example_channel',
    evidenceUpdateTypes: ['channel_post', 'my_chat_member'],
    botStatus: 'administrator',
    canPostMessages: true,
    lastSeenUpdateId: '25',
    lastSeenAt: '2026-12-01T10:00:00.000Z',
    active: true,
  });
  assert.equal(poolCalls[0].parameters[0], '-100123');
  assert.match(poolCalls[0].sql, /where chat_id = \$1::bigint/);
});

test('destination transaction stores the configured send-as peer and appends safe audit JSON', async () => {
  const { pool, clientCalls } = makePool();
  const repository = new PostgresRepository({ pool });
  await repository.transaction(async (transaction) => {
    await transaction.upsertDestination({
      environment: 'staging',
      purpose: 'publish',
      chatId: '-100123',
      changedBy: ADMIN_ID,
      verifiedAt: '2026-12-01T10:00:00.000Z',
      mtprotoPeerId: '@example_channel',
      sendAsVerifiedAt: '2026-12-01T10:00:00.000Z',
    });
    await transaction.appendAudit({
      actorAdminId: ADMIN_ID,
      action: 'destination.configure',
      resourceType: 'destination',
      resourceId: 'staging:publish',
      metadata: { chatId: '-100123', chatType: 'channel' },
    });
  });
  const destination = clientCalls.find(({ sql }) => sql.startsWith('insert into app_private.destination_bindings'));
  assert.match(destination.sql, /values \(\$1, \$2, \$3::bigint, \$4::uuid, \$5::timestamptz, \$6, \$7::timestamptz\)/);
  assert.match(destination.sql, /mtproto_peer_id = excluded\.mtproto_peer_id/);
  assert.equal(destination.parameters[2], '-100123');
  assert.equal(destination.parameters[5], '@example_channel');
  assert.equal(destination.parameters[6], '2026-12-01T10:00:00.000Z');
  const audit = clientCalls.find(({ sql }) => sql.startsWith('insert into app_private.audit_events'));
  assert.equal(audit.parameters[0], ADMIN_ID);
  assert.equal(audit.parameters[4], JSON.stringify({ chatId: '-100123', chatType: 'channel' }));
});

test('destination send-as peer and its verification time must be set or cleared together', async () => {
  const { pool, clientCalls } = makePool();
  const repository = new PostgresRepository({ pool });
  const base = {
    environment: 'staging',
    purpose: 'publish',
    chatId: '-100123',
    changedBy: ADMIN_ID,
    verifiedAt: '2026-12-01T10:00:00.000Z',
  };

  // A moderation destination carries neither.
  await repository.transaction((transaction) => transaction.upsertDestination({
    ...base, purpose: 'moderation',
  }));
  const moderation = clientCalls.find(({ sql }) => sql.startsWith('insert into app_private.destination_bindings'));
  assert.equal(moderation.parameters[5], null);
  assert.equal(moderation.parameters[6], null);

  // Half-configured pairs would violate the table CHECK; they are refused before SQL.
  const countInserts = () => clientCalls.filter(
    ({ sql }) => sql.startsWith('insert into app_private.destination_bindings'),
  ).length;
  const before = countInserts();
  await assert.rejects(repository.transaction((transaction) => transaction.upsertDestination({
    ...base, mtprotoPeerId: '@example_channel',
  })), { code: 'INVALID_STORAGE_INPUT' });
  await assert.rejects(repository.transaction((transaction) => transaction.upsertDestination({
    ...base, sendAsVerifiedAt: '2026-12-01T10:00:00.000Z',
  })), { code: 'INVALID_STORAGE_INPUT' });
  await assert.rejects(repository.transaction((transaction) => transaction.upsertDestination({
    ...base, mtprotoPeerId: 'has space', sendAsVerifiedAt: '2026-12-01T10:00:00.000Z',
  })), { code: 'INVALID_STORAGE_INPUT' });
  assert.equal(countInserts(), before, 'invalid input must not reach the database');
});

test('audit rejects secret-bearing metadata before issuing SQL', async () => {
  const { pool, clientCalls } = makePool();
  const repository = new PostgresRepository({ pool });
  await assert.rejects(repository.transaction((transaction) => transaction.appendAudit({
    actorAdminId: ADMIN_ID,
    action: 'test.event',
    resourceType: 'test',
    metadata: { nested: { Bot_Token: 'not-stored' } },
  })), { code: 'INVALID_AUDIT_METADATA' });
  assert.equal(clientCalls.some(({ sql }) => sql.startsWith('insert into app_private.audit_events')), false);
  assert.equal(clientCalls.at(-1).sql, 'rollback');
});
