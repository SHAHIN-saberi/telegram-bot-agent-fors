import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import {
  runCoreMigration,
  runFlowMigration,
  runOwnerForwardMigration,
  runRuntimeRoleMigration,
} from '../db/migrate.mjs';
import { PostgresRepository } from '../src/repositories/postgres-repository.mjs';
import { ApplicationError } from '../src/domain/errors.mjs';
import { createOutboxDispatcher } from '../src/services/outbox-dispatcher.mjs';
import {
  clearOwnerForwardDestination,
  configureOwnerForwardDestination,
  listOwnerDialogs,
} from '../src/services/owner-forward-service.mjs';

const CORE_URL = new URL('../db/migrations/202612010001_core.sql', import.meta.url);
const ROLE_URL = new URL('../db/migrations/202612010002_runtime_role.sql', import.meta.url);
const FLOW_URL = new URL('../db/migrations/202612010003_flow.sql', import.meta.url);
const OWNER_FORWARD_URL = new URL('../db/migrations/202612070001_owner_forward.sql', import.meta.url);
const NOW = new Date('2026-12-07T12:00:00.000Z');
const CLOCK = () => new Date(NOW.getTime());
const OWNER_ID = '777001';
const STAGING_CHAT = '-1001112223334';
const CHANNEL_CHAT = '-1009998887776';
const FORWARD_PEER = 'channel:424242';
const FORWARD_CHAT = '-100424242';
const USER_ID = 555_001;

function pgCompatiblePool(db) {
  return {
    async query(sql, parameters = []) { return db.query(sql, parameters); },
    async connect() {
      return {
        async query(sql, parameters = []) { return db.query(sql, parameters); },
        release() {},
      };
    },
    async end() { await db.close(); },
  };
}

function migrationClient(db) {
  return {
    query(sql, parameters = []) {
      const isMigration = sql.includes('create schema if not exists app_private;')
        || sql.includes('create role telegram_panel_runtime login')
        || sql.includes("values ('202612010003_flow'")
        || sql.includes("values ('202612070001_owner_forward'");
      return isMigration && parameters.length === 0 ? db.exec(sql) : db.query(sql, parameters);
    },
  };
}

const STAGES = ['core', 'runtime', 'flow', 'ownerForward'];

async function createDatabase({ stages = STAGES } = {}) {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema vault;
    create table vault.secrets (
      id uuid primary key default gen_random_uuid(),
      name text not null,
      secret text not null,
      description text not null default ''
    );
    create view vault.decrypted_secrets as
      select id, secret as decrypted_secret from vault.secrets;
    create function vault.create_secret(
      new_secret text, new_name text default null, new_description text default '', new_key_id uuid default null
    ) returns uuid language plpgsql as $function$
    declare secret_id uuid;
    begin
      insert into vault.secrets (name, secret, description)
      values (new_name, new_secret, new_description)
      returning id into secret_id;
      return secret_id;
    end
    $function$;
  `);
  const client = migrationClient(db);
  if (stages.includes('core')) await runCoreMigration(client, await readFile(CORE_URL, 'utf8'));
  if (stages.includes('runtime')) {
    await runRuntimeRoleMigration(client, await readFile(ROLE_URL, 'utf8'), 'R'.repeat(48));
  }
  if (stages.includes('flow')) await runFlowMigration(client, await readFile(FLOW_URL, 'utf8'));
  if (stages.includes('ownerForward')) {
    await runOwnerForwardMigration(client, await readFile(OWNER_FORWARD_URL, 'utf8'));
  }
  return db;
}

/** Admin, known chats, both bindings and a connected Owner session. */
async function seed(repository, db, { ownerConnected = true } = {}) {
  const admin = await repository.transaction(async (tx) => {
    await tx.acquireBootstrapLock();
    return tx.createAdminAccount({ username: 'forward-admin', passwordHash: 'x'.repeat(64) });
  });
  await db.query(`
    insert into app_private.known_chats (chat_id, chat_type, title, evidence_update_types, bot_status, can_post_messages, active, last_seen_update_id, last_seen_at)
    values ($1::bigint, 'supergroup', 'Kir', array['my_chat_member'], 'administrator', true, true, null, now()),
           ($2::bigint, 'channel', 'Feed', array['channel_post'], null, false, true, null, now())
  `, [STAGING_CHAT, CHANNEL_CHAT]);
  const vaultSecretId = await repository.createVaultSecret({
    secret: '424242424:owner_forward_test_fake_token',
    name: 'telegram_bot_token',
    description: 'Owner forward test token',
  });
  await repository.transaction((tx) => tx.setBotIntegration({
    botUserId: '424242424', botUsername: 'owner_forward_test_bot', vaultSecretId, updatedBy: admin.id,
  }));
  await repository.transaction(async (tx) => {
    await tx.upsertDestination({
      environment: 'staging', purpose: 'moderation', chatId: STAGING_CHAT,
      changedBy: admin.id, verifiedAt: NOW.toISOString(),
    });
    await tx.upsertDestination({
      environment: 'production', purpose: 'publish', chatId: CHANNEL_CHAT,
      changedBy: admin.id, verifiedAt: NOW.toISOString(),
    });
    if (ownerConnected) {
      const vaultSecretId = await tx.createOwnerVaultSecret({
        secret: 'owner-session-string-not-a-real-secret', description: 'Owner forward test session',
      });
      await tx.connectOwnerSession({
        ownerUserId: OWNER_ID, vaultSecretId, connectedAt: NOW.toISOString(),
      });
    }
  });
  return admin;
}

function panelActor(adminId, { stepUpVerifiedAt = NOW.toISOString(), authLevel = 'full' } = {}) {
  return {
    adminId,
    authLevel,
    role: 'superadmin',
    active: true,
    stepUpVerifiedAt,
  };
}

const DIALOGS = [
  { peerKey: 'channel:1112223334', chatId: STAGING_CHAT, chatType: 'supergroup', title: 'Kir', username: null, canSend: true },
  { peerKey: FORWARD_PEER, chatId: FORWARD_CHAT, chatType: 'channel', title: 'Forward target', username: 'forward_target', canSend: true },
  { peerKey: 'self:777001', chatId: OWNER_ID, chatType: 'self', title: 'Saved', username: null, canSend: true },
  { peerKey: 'channel:31337', chatId: '-10031337', chatType: 'supergroup', title: 'Read only', username: null, canSend: false },
];

function fakeMtproto({ forward } = {}) {
  const calls = [];
  return {
    calls,
    async publish() { throw new Error('channel publish must not run when a forward destination exists'); },
    async listDialogs({ expectedOwnerUserId }) {
      calls.push(['listDialogs', expectedOwnerUserId]);
      return { ownerUserId: OWNER_ID, dialogs: DIALOGS };
    },
    async forward(input) {
      calls.push(['forward', input]);
      if (forward) return forward(input);
      return {
        messageIds: ['9001'],
        peerKey: input.destination.peerKey,
        destinationChatId: input.destination.chatId,
        ownerUserId: OWNER_ID,
        forwardedAt: NOW.getTime(),
      };
    },
  };
}

function fakeTelegram() {
  const calls = [];
  let nextMessageId = 7_000;
  return {
    calls,
    async copyMessage({ chatId, fromChatId, messageId }) {
      calls.push(['copyMessage', chatId, fromChatId, messageId]);
      nextMessageId += 1;
      return { chatId, messageId: String(nextMessageId) };
    },
    async copyMessages({ chatId, fromChatId, messageIds }) {
      calls.push(['copyMessages', chatId, fromChatId, messageIds]);
      return messageIds.map(() => String((nextMessageId += 1)));
    },
    async sendMenu({ chatId, text }) {
      calls.push(['sendMenu', chatId, text]);
      nextMessageId += 1;
      return { chatId, messageId: String(nextMessageId) };
    },
    async editMenu({ chatId, messageId, text }) {
      calls.push(['editMenu', chatId, messageId, text]);
      return { chatId, messageId: String(messageId) };
    },
    async editMessageReplyMarkup({ chatId, messageId }) {
      calls.push(['editMessageReplyMarkup', chatId, messageId]);
      return { chatId, messageId: String(messageId) };
    },
    async deleteMessage({ chatId, messageId }) {
      calls.push(['deleteMessage', chatId, messageId]);
      return true;
    },
  };
}

async function seedApprovedSubmission(db, id) {
  await db.query(`
    insert into app_private.submissions
      (id, source_user_id, source_chat_id, source_message_ids, staging_chat_id, staging_message_ids, state)
    values ($1::uuid, $2::bigint, $2::bigint, array[42]::bigint[], $3::bigint, array[55]::bigint[], 'approved')
  `, [id, USER_ID, STAGING_CHAT]);
  await db.query(`
    insert into app_private.outbox_jobs (dedupe_key, job_type, payload, status, available_at, priority)
    values ($1, 'publish', $2::jsonb, 'pending', $3::timestamptz, 50)
  `, [`publish:${id}`, JSON.stringify({ submissionId: id }), NOW.toISOString()]);
}

async function submissionRow(db, id) {
  const result = await db.query(`
    select state, publish_send_as_peer, published_message_ids::text[] as published
    from app_private.submissions where id = $1::uuid
  `, [id]);
  return result.rows[0];
}

async function jobRow(db, dedupeKey) {
  const result = await db.query(`
    select status, last_error, result, attempts, available_at > $2::timestamptz as delayed
    from app_private.outbox_jobs where dedupe_key = $1
  `, [dedupeKey, NOW.toISOString()]);
  return result.rows[0] ?? null;
}

test('owner forward migration needs the core schema and the runtime role, and is checksum-guarded', async () => {
  const db = await createDatabase({ stages: ['core'] });
  try {
    const client = migrationClient(db);
    const template = await readFile(OWNER_FORWARD_URL, 'utf8');
    // Core alone is not enough: the grants target the runtime role.
    await assert.rejects(runOwnerForwardMigration(client, template), {
      code: 'MIGRATION_SEQUENCE_UNSUPPORTED',
    });
    await runRuntimeRoleMigration(client, await readFile(ROLE_URL, 'utf8'), 'R'.repeat(48));
    assert.equal(await runOwnerForwardMigration(client, template), 'applied');
    assert.equal(await runOwnerForwardMigration(client, template), 'already_applied');
    await assert.rejects(runOwnerForwardMigration(client, `${template}\n-- changed\n`), {
      code: 'MIGRATION_CHECKSUM_MISMATCH',
    });

    const table = await db.query(`
      select relrowsecurity from pg_class
      where oid = 'app_private.owner_forward_destinations'::regclass
    `);
    assert.equal(table.rows[0].relrowsecurity, true, 'RLS must be on for the runtime role');
    const privileges = await db.query(`
      select has_table_privilege('telegram_panel_runtime', 'app_private.owner_forward_destinations', 'INSERT') as insert_ok,
        has_table_privilege('anon', 'app_private.owner_forward_destinations', 'SELECT') as anon_select
    `);
    assert.equal(privileges.rows[0].insert_ok, true);
    assert.equal(privileges.rows[0].anon_select, false);
    // The table is not a destination binding: nothing references known_chats.
    const foreignKeys = await db.query(`
      select count(*)::integer as count from pg_constraint
      where conrelid = 'app_private.owner_forward_destinations'::regclass and contype = 'f'
    `);
    assert.equal(foreignKeys.rows[0].count, 1, 'only changed_by references another table');
  } finally {
    await db.close();
  }
});

test('repository keeps exactly one forward destination and rejects malformed input', async () => {
  const db = await createDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  try {
    const admin = await seed(repository, db);
    assert.equal(await repository.transaction((tx) => tx.getOwnerForwardDestination()), null);

    await repository.transaction((tx) => tx.upsertOwnerForwardDestination({
      peerKey: FORWARD_PEER, chatId: FORWARD_CHAT, chatType: 'channel', title: 'Forward target',
      username: 'forward_target', changedBy: admin.id, verifiedAt: NOW.toISOString(),
    }));
    const stored = await repository.transaction((tx) => tx.getOwnerForwardDestination());
    assert.deepEqual(stored, {
      peerKey: FORWARD_PEER,
      chatId: FORWARD_CHAT,
      chatType: 'channel',
      title: 'Forward target',
      username: 'forward_target',
      active: true,
      verifiedAt: stored.verifiedAt,
      updatedAt: stored.updatedAt,
    });
    assert.equal(Date.parse(stored.verifiedAt), NOW.getTime());

    // A second choice replaces the first: there is one forward destination, not a list.
    await repository.transaction((tx) => tx.upsertOwnerForwardDestination({
      peerKey: 'self:777001', chatId: OWNER_ID, chatType: 'self', title: null,
      username: null, changedBy: admin.id, verifiedAt: NOW.toISOString(),
    }));
    const replaced = await repository.transaction((tx) => tx.getOwnerForwardDestination());
    assert.equal(replaced.peerKey, 'self:777001');
    const rows = await db.query('select count(*)::integer as count from app_private.owner_forward_destinations');
    assert.equal(rows.rows[0].count, 1);

    for (const selection of [
      { peerKey: 'channel:abc' },
      { peerKey: 'bot:1' },
      { peerKey: FORWARD_PEER, chatType: 'bot' },
      { peerKey: FORWARD_PEER, chatType: 'channel', username: 'not a username' },
      { peerKey: FORWARD_PEER, chatType: 'channel', title: 'x'.repeat(257) },
      { peerKey: FORWARD_PEER, chatType: 'channel', changedBy: 'not-a-uuid' },
    ]) {
      await assert.rejects(
        repository.transaction((tx) => tx.upsertOwnerForwardDestination({
          chatId: FORWARD_CHAT, changedBy: admin.id, verifiedAt: NOW.toISOString(), ...selection,
        })),
        (error) => error instanceof ApplicationError && error.code === 'INVALID_STORAGE_INPUT',
        JSON.stringify(selection),
      );
    }

    assert.equal(await repository.transaction((tx) => tx.clearOwnerForwardDestination()), true);
    assert.equal(await repository.transaction((tx) => tx.clearOwnerForwardDestination()), false);
    assert.equal(await repository.transaction((tx) => tx.getOwnerForwardDestination()), null);
  } finally {
    await db.close();
  }
});

test('service lists the Owner dialogs, refuses what is not a live writable dialog, and audits the choice', async () => {
  const db = await createDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  try {
    const admin = await seed(repository, db);
    const mtproto = fakeMtproto();
    const listed = await listOwnerDialogs({ repository, mtproto, env: {} });
    assert.equal(listed.ownerUserId, OWNER_ID);
    // The review group is the source of every forward, so it is never offered.
    assert.deepEqual(listed.dialogs.map((dialog) => dialog.peerKey), [
      FORWARD_PEER, 'self:777001', 'channel:31337',
    ]);
    assert.deepEqual(listed.source, {
      configured: true, chatId: STAGING_CHAT, title: 'Kir',
      peerKey: 'channel:1112223334', available: true,
    });
    assert.deepEqual(mtproto.calls, [['listDialogs', OWNER_ID]]);

    const destination = await configureOwnerForwardDestination({
      actor: panelActor(admin.id), repository, mtproto, env: {}, peerKey: FORWARD_PEER, now: CLOCK,
    });
    assert.equal(destination.peerKey, FORWARD_PEER);
    assert.equal(destination.chatType, 'channel');
    const stored = await repository.transaction((tx) => tx.getOwnerForwardDestination());
    assert.equal(stored.peerKey, FORWARD_PEER);
    assert.equal(stored.username, 'forward_target');
    const audits = await db.query(`
      select action, resource_id, actor_admin_id::text from app_private.audit_events
      where action like 'owner_forward.%' order by created_at
    `);
    assert.deepEqual(audits.rows, [{
      action: 'owner_forward.configure', resource_id: FORWARD_PEER, actor_admin_id: admin.id,
    }]);

    const refuse = async (peerKey, code, status) => {
      await assert.rejects(
        configureOwnerForwardDestination({
          actor: panelActor(admin.id), repository, mtproto, env: {}, peerKey, now: CLOCK,
        }),
        (error) => error instanceof ApplicationError && error.code === code && error.status === status,
        peerKey,
      );
    };
    await refuse('channel:555', 'FORWARD_DESTINATION_NOT_FOUND', 404);
    await refuse('channel:31337', 'FORWARD_DESTINATION_NOT_SENDABLE', 409);
    await refuse('channel:1112223334', 'FORWARD_DESTINATION_NOT_FOUND', 404);
    await refuse('channel:abc', 'FORWARD_DESTINATION_INVALID', 400);

    // A stale Passkey confirmation, a non-full session and a missing executor fail closed.
    await assert.rejects(
      configureOwnerForwardDestination({
        actor: panelActor(admin.id, { stepUpVerifiedAt: new Date(NOW.getTime() - 10 * 60_000).toISOString() }),
        repository, mtproto, env: {}, peerKey: FORWARD_PEER, now: CLOCK,
      }),
      (error) => error.code === 'STEP_UP_REQUIRED' && error.status === 403,
    );
    await assert.rejects(
      configureOwnerForwardDestination({
        actor: panelActor(admin.id, { authLevel: 'intermediate' }),
        repository, mtproto, env: {}, peerKey: FORWARD_PEER, now: CLOCK,
      }),
      (error) => error.code === 'ADMIN_FORBIDDEN',
    );
    await assert.rejects(
      configureOwnerForwardDestination({
        actor: panelActor(admin.id), repository, mtproto: null, env: {}, peerKey: FORWARD_PEER, now: CLOCK,
      }),
      (error) => error.code === 'OWNER_FORWARD_UNAVAILABLE' && error.status === 503,
    );
    // None of the refusals changed the stored choice.
    assert.equal(
      (await repository.transaction((tx) => tx.getOwnerForwardDestination())).peerKey,
      FORWARD_PEER,
    );

    assert.equal(await clearOwnerForwardDestination({
      actor: panelActor(admin.id), repository, now: CLOCK,
    }), true);
    assert.equal(await repository.transaction((tx) => tx.getOwnerForwardDestination()), null);
  } finally {
    await db.close();
  }
});

test('service says so when the Owner session is not connected or cannot see the review group', async () => {
  const db = await createDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  try {
    const admin = await seed(repository, db, { ownerConnected: false });
    await assert.rejects(
      listOwnerDialogs({ repository, mtproto: fakeMtproto(), env: {} }),
      (error) => error.code === 'OWNER_SESSION_NOT_CONNECTED' && error.status === 409,
    );
    await assert.rejects(
      configureOwnerForwardDestination({
        actor: panelActor(admin.id), repository, mtproto: fakeMtproto(), env: {},
        peerKey: FORWARD_PEER, now: CLOCK,
      }),
      (error) => error.code === 'OWNER_SESSION_NOT_CONNECTED',
    );
  } finally {
    await db.close();
  }

  const other = await createDatabase();
  const otherRepository = new PostgresRepository({ pool: pgCompatiblePool(other) });
  try {
    await seed(otherRepository, other);
    const blind = fakeMtproto();
    blind.listDialogs = async () => ({
      ownerUserId: OWNER_ID,
      dialogs: DIALOGS.filter((dialog) => dialog.peerKey !== 'channel:1112223334'),
    });
    const listed = await listOwnerDialogs({ repository: otherRepository, mtproto: blind, env: {} });
    assert.equal(listed.source.available, false, 'the account cannot see the review group');
    assert.equal(listed.dialogs.length, 3);
  } finally {
    await other.close();
  }
});

test('dispatcher forwards an approved copy through the Owner account instead of the channel', async () => {
  const db = await createDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  try {
    const admin = await seed(repository, db);
    await repository.transaction((tx) => tx.upsertOwnerForwardDestination({
      peerKey: FORWARD_PEER, chatId: FORWARD_CHAT, chatType: 'channel', title: 'Forward target',
      username: 'forward_target', changedBy: admin.id, verifiedAt: NOW.toISOString(),
    }));
    const submissionId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await seedApprovedSubmission(db, submissionId);

    const telegram = fakeTelegram();
    const mtproto = fakeMtproto();
    const dispatcher = createOutboxDispatcher({
      repository, telegramFactory: () => telegram, mtproto, env: {}, now: CLOCK,
    });
    const summary = await dispatcher.drain({ limit: 10, maxMs: 5_000 });
    assert.equal(summary.failed, 0);
    assert.equal(summary.uncertain, 0);

    const row = await submissionRow(db, submissionId);
    assert.equal(row.state, 'published');
    assert.equal(row.publish_send_as_peer, FORWARD_PEER, 'the forward peer is recorded, not a channel');
    assert.deepEqual(row.published, ['9001']);

    const forward = mtproto.calls.find(([kind]) => kind === 'forward')?.[1];
    assert.ok(forward, 'the Owner executor must run the forward');
    assert.equal(forward.destination.peerKey, FORWARD_PEER);
    assert.equal(forward.expectedOwnerUserId, OWNER_ID);
    assert.equal(forward.ownerSession.status, 'connected');
    // The anonymous review copy is the source, never the bot's private chat.
    assert.equal(forward.submission.stagingChatId, STAGING_CHAT);
    assert.deepEqual(forward.submission.stagingMessageIds.map(String), ['55']);

    // Nothing went to the publish channel through the Bot API.
    assert.equal(telegram.calls.some(([method, chatId]) => method === 'copyMessage' && chatId === CHANNEL_CHAT), false);
    const publishJob = await jobRow(db, `publish:${submissionId}`);
    assert.equal(publishJob.status, 'complete');
    assert.equal(publishJob.result.via, 'owner-forward');
    assert.equal(publishJob.result.peerKey, FORWARD_PEER);
    // The review card and the sender are told in the same drain.
    assert.equal((await jobRow(db, `card:${submissionId}:published`)).status, 'complete');
    assert.equal((await jobRow(db, `notify:${USER_ID}:published:${submissionId}`)).status, 'complete');
    assert.equal(telegram.calls.some(([method, chatId]) => method === 'sendMenu' && String(chatId) === String(USER_ID)), true);
  } finally {
    await db.close();
  }
});

test('without a forward destination the channel publish through the Bot API is unchanged', async () => {
  const db = await createDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  try {
    await seed(repository, db);
    const submissionId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await seedApprovedSubmission(db, submissionId);
    const telegram = fakeTelegram();
    const mtproto = fakeMtproto();
    const dispatcher = createOutboxDispatcher({
      repository, telegramFactory: () => telegram, mtproto, env: {}, now: CLOCK,
    });
    await dispatcher.drain({ limit: 10, maxMs: 5_000 });

    assert.equal((await submissionRow(db, submissionId)).state, 'published');
    assert.equal(telegram.calls.some(
      ([method, chatId, fromChatId, messageId]) => method === 'copyMessage'
        && chatId === CHANNEL_CHAT && fromChatId === STAGING_CHAT && String(messageId) === '55',
    ), true);
    assert.equal(mtproto.calls.some(([kind]) => kind === 'forward'), false);
  } finally {
    await db.close();
  }
});

test('an unprovable forward is frozen for review; a refusal stays retryable and says so once', async () => {
  const db = await createDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  try {
    const admin = await seed(repository, db);
    await repository.transaction((tx) => tx.upsertOwnerForwardDestination({
      peerKey: FORWARD_PEER, chatId: FORWARD_CHAT, chatType: 'channel', title: 'Forward target',
      username: null, changedBy: admin.id, verifiedAt: NOW.toISOString(),
    }));

    const uncertainId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    await seedApprovedSubmission(db, uncertainId);
    const telegram = fakeTelegram();
    const uncertain = createOutboxDispatcher({
      repository,
      telegramFactory: () => telegram,
      mtproto: fakeMtproto({
        forward: async () => { throw new ApplicationError('FORWARD_UNCERTAIN', 409); },
      }),
      env: {},
      now: CLOCK,
    });
    const summary = await uncertain.drain({ limit: 10, maxMs: 5_000 });
    assert.equal(summary.uncertain, 1);
    assert.equal((await submissionRow(db, uncertainId)).state, 'publish_uncertain');
    assert.equal((await jobRow(db, `publish:${uncertainId}`)).status, 'uncertain');
    // A frozen submission is never picked up again by a later drain.
    await uncertain.drain({ limit: 10, maxMs: 5_000 });
    assert.equal((await submissionRow(db, uncertainId)).state, 'publish_uncertain');

    const rejectedId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    await seedApprovedSubmission(db, rejectedId);
    const rejected = createOutboxDispatcher({
      repository,
      telegramFactory: () => telegram,
      mtproto: fakeMtproto({
        forward: async () => { throw new ApplicationError('FORWARD_REJECTED', 409); },
      }),
      env: {},
      now: CLOCK,
    });
    await rejected.drain({ limit: 10, maxMs: 5_000 });
    assert.equal((await submissionRow(db, rejectedId)).state, 'publishing', 'nothing was sent, so it stays retryable');
    const rejectedJob = await jobRow(db, `publish:${rejectedId}`);
    assert.equal(rejectedJob.status, 'pending');
    assert.equal(rejectedJob.last_error, 'FORWARD_REJECTED');
    assert.equal(rejectedJob.delayed, true);
    const notice = await db.query(`
      select payload->>'chatId' as chat_id, payload->>'text' as text from app_private.outbox_jobs
      where dedupe_key = $1
    `, [`notify:${STAGING_CHAT}:forward-blocked:${rejectedId}`]);
    assert.equal(notice.rows[0].chat_id, STAGING_CHAT);
    assert.match(notice.rows[0].text, /فوروارد انجام نشد/);
  } finally {
    await db.close();
  }
});

test('a forward waits for an executor and for a connected Owner session instead of failing', async () => {
  const db = await createDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  try {
    const admin = await seed(repository, db, { ownerConnected: false });
    await repository.transaction((tx) => tx.upsertOwnerForwardDestination({
      peerKey: FORWARD_PEER, chatId: FORWARD_CHAT, chatType: 'channel', title: 'Forward target',
      username: null, changedBy: admin.id, verifiedAt: NOW.toISOString(),
    }));
    const submissionId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    await seedApprovedSubmission(db, submissionId);
    const telegram = fakeTelegram();

    // The Owner is not logged in: the job stays queued, the submission stays approved.
    const withoutOwner = createOutboxDispatcher({
      repository, telegramFactory: () => telegram, mtproto: fakeMtproto(), env: {}, now: CLOCK,
    });
    await withoutOwner.drain({ limit: 10, maxMs: 5_000 });
    let job = await jobRow(db, `publish:${submissionId}`);
    assert.equal(job.status, 'pending');
    assert.equal(job.last_error, 'FORWARD_BLOCKED_OWNER_SESSION');
    assert.equal(job.delayed, true);
    assert.equal((await submissionRow(db, submissionId)).state, 'approved');

    await repository.transaction(async (tx) => {
      const vaultSecretId = await tx.createOwnerVaultSecret({
        secret: 'owner-session-string-not-a-real-secret', description: 'Owner forward test session',
      });
      await tx.connectOwnerSession({
        ownerUserId: OWNER_ID, vaultSecretId, connectedAt: NOW.toISOString(),
      });
    });

    // The inline webhook relay without an executor: the cron or the worker picks it up.
    const withoutExecutor = createOutboxDispatcher({
      repository,
      telegramFactory: () => telegram,
      mtproto: null,
      env: {},
      now: () => new Date(NOW.getTime() + 6 * 60_000),
    });
    await withoutExecutor.drain({ limit: 10, maxMs: 5_000 });
    job = await jobRow(db, `publish:${submissionId}`);
    assert.equal(job.status, 'pending');
    assert.equal(job.last_error, 'FORWARD_BLOCKED_EXECUTOR');
    assert.equal((await submissionRow(db, submissionId)).state, 'approved');

    const mtproto = fakeMtproto();
    const withExecutor = createOutboxDispatcher({
      repository,
      telegramFactory: () => telegram,
      mtproto,
      env: {},
      now: () => new Date(NOW.getTime() + 6 * 60_000),
    });
    // A blocked job is not due yet: a drain at the same instant must not run it twice.
    await withExecutor.drain({ limit: 10, maxMs: 5_000 });
    assert.equal(mtproto.calls.length, 0);
    assert.equal((await submissionRow(db, submissionId)).state, 'approved');

    const later = createOutboxDispatcher({
      repository,
      telegramFactory: () => telegram,
      mtproto,
      env: {},
      now: () => new Date(NOW.getTime() + 12 * 60_000),
    });
    await later.drain({ limit: 10, maxMs: 5_000 });
    assert.equal((await submissionRow(db, submissionId)).state, 'published');
    job = await jobRow(db, `publish:${submissionId}`);
    assert.equal(job.status, 'complete');
    assert.equal(job.attempts, 3);
    assert.equal(mtproto.calls.filter(([kind]) => kind === 'forward').length, 1, 'exactly one forward');
  } finally {
    await db.close();
  }
});
