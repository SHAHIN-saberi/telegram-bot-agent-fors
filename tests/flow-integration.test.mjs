import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { runCoreMigration, runFlowMigration, runRuntimeRoleMigration } from '../db/migrate.mjs';
import { PostgresRepository } from '../src/repositories/postgres-repository.mjs';
import { createTelegramWebhookSecret } from '../src/security/webhook-secret.mjs';
import { processTelegramUpdate } from '../src/services/update-router.mjs';
import { createOutboxDispatcher } from '../src/services/outbox-dispatcher.mjs';

const CORE_URL = new URL('../db/migrations/202612010001_core.sql', import.meta.url);
const ROLE_URL = new URL('../db/migrations/202612010002_runtime_role.sql', import.meta.url);
const FLOW_URL = new URL('../db/migrations/202612010003_flow.sql', import.meta.url);
const NOW = new Date('2026-12-01T12:00:00.000Z');
const CLOCK = () => new Date(NOW.getTime() + 5_000);
const RATE_LIMIT_SECRET = 'flow_rate_limit_secret_value_0123456789';
const STAGING_CHAT = '-1001112223334';
const CHANNEL_CHAT = '-1009998887776';
const USER_ID = 555_001;
const ADMIN_TG_ID = 999_001;
const BOT_ID = '424242424';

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

function createFakeTelegram() {
  const calls = [];
  let nextMessageId = 7_000;
  const api = {
    calls,
    async sendMenu({ chatId, text, buttons }) {
      calls.push(['sendMenu', chatId, text, buttons]);
      nextMessageId += 1;
      return { chatId, messageId: String(nextMessageId) };
    },
    async editMenu({ chatId, messageId, text, buttons }) {
      calls.push(['editMenu', chatId, messageId, text, buttons]);
      return { chatId, messageId: String(messageId) };
    },
    async answerCallback(callbackId) {
      calls.push(['answerCallback', callbackId]);
    },
    async copyMessage({ chatId, fromChatId, messageId }) {
      calls.push(['copyMessage', chatId, fromChatId, messageId]);
      nextMessageId += 1;
      return { chatId, messageId: String(nextMessageId) };
    },
    async copyMessages({ chatId, fromChatId, messageIds }) {
      calls.push(['copyMessages', chatId, fromChatId, messageIds]);
      return messageIds.map(() => String((nextMessageId += 1)));
    },
    async deleteMessage({ chatId, messageId }) {
      calls.push(['deleteMessage', chatId, messageId]);
      return true;
    },
    async getChat(chatId) {
      return { id: chatId, type: chatId === CHANNEL_CHAT ? 'channel' : 'supergroup', title: 'Flow' };
    },
    async getChatMember() {
      return { userId: BOT_ID, status: 'administrator', isMember: true, canPostMessages: true };
    },
  };
  return api;
}

async function setupDatabase() {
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
  const migrationClient = {
    query(sql, parameters = []) {
      const isMigration = sql.includes('create schema if not exists app_private;')
        || sql.includes('create role telegram_panel_runtime login')
        || sql.includes("values ('202612010003_flow'");
      return isMigration && parameters.length === 0 ? db.exec(sql) : db.query(sql, parameters);
    },
  };
  await runCoreMigration(migrationClient, await readFile(CORE_URL, 'utf8'));
  await runRuntimeRoleMigration(migrationClient, await readFile(ROLE_URL, 'utf8'), 'R'.repeat(48));
  await runFlowMigration(migrationClient, await readFile(FLOW_URL, 'utf8'));
  return db;
}

test('start, intake, moderation and queue flow persist end to end without raw content', async () => {
  const db = await setupDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  const fake = createFakeTelegram();
  const secret = createTelegramWebhookSecret();
  const routerConfig = { rateLimitSecret: RATE_LIMIT_SECRET };
  const dispatcher = createOutboxDispatcher({
    repository,
    telegramFactory: () => fake,
    mtproto: null,
    now: CLOCK,
  });

  try {
    const admin = await repository.transaction(async (tx) => {
      await tx.acquireBootstrapLock();
      return tx.createAdminAccount({ username: 'flow-admin', passwordHash: 'x'.repeat(64) });
    });
    await db.query(`
      insert into app_private.known_chats (chat_id, chat_type, title, evidence_update_types, bot_status, can_post_messages, active, last_seen_update_id, last_seen_at)
      values ($1::bigint, 'supergroup', 'Moderation', array['my_chat_member'], 'administrator', true, true, null, now()),
             ($2::bigint, 'channel', 'Feed', array['channel_post'], null, false, true, null, now())
    `, [STAGING_CHAT, CHANNEL_CHAT]);
    await db.query(`
      insert into app_private.telegram_updates (update_id, update_type, payload_sha256, received_at, processed_at)
      values (1, 'my_chat_member', $1, now(), now())
    `, [Buffer.alloc(32, 7)]);
    await repository.transaction(async (tx) => {
      await tx.upsertDestination({
        environment: 'staging', purpose: 'moderation', chatId: STAGING_CHAT,
        changedBy: admin.id, verifiedAt: NOW.toISOString(),
      });
      await tx.upsertDestination({
        environment: 'staging', purpose: 'publish', chatId: CHANNEL_CHAT,
        changedBy: admin.id, verifiedAt: NOW.toISOString(),
      });
      await tx.upsertTelegramAdmin({ userId: ADMIN_TG_ID, label: 'سردبیر', addedBy: admin.id, now: NOW });
    });

    const vaultSecretId = await repository.createVaultSecret({
      secret: '424242424:flow_test_fake_token_value',
      name: 'telegram_bot_token',
      description: 'Flow integration test token',
    });
    await repository.transaction((tx) => tx.setBotIntegration({
      botUserId: BOT_ID,
      botUsername: 'flow_test_bot',
      vaultSecretId,
      updatedBy: admin.id,
    }));

    const route = (update, updateNow = () => NOW) => processTelegramUpdate({
      receivedSecret: secret,
      expectedSecret: secret,
      update,
      repository,
      config: routerConfig,
      now: updateNow,
    });

    // 1) /start activates intake without consent; duplicates never toggle it.
    const startUpdate = {
      update_id: 100_001,
      message: {
        message_id: 1,
        date: Math.floor(NOW.getTime() / 1000),
        chat: { id: USER_ID, type: 'private' },
        from: { id: USER_ID, is_bot: false, username: 'alice', first_name: 'Alice' },
        text: '/start',
      },
    };
    const started = await route(startUpdate);
    assert.equal(started.duplicate, false);
    assert.equal(started.jobs.length, 1);
    assert.equal(started.jobs[0].jobType, 'notify');
    const duplicateStart = await route(startUpdate);
    assert.equal(duplicateStart.duplicate, true);

    let summary = await dispatcher.drain({ limit: 10, maxMs: 4_000 });
    assert.equal(summary.claimed, 1);
    assert.equal(summary.completed, 1);
    assert.equal(fake.calls[0][0], 'sendMenu');
    assert.match(fake.calls[0][2], /در حال ارسال پیام به crush/);
    let user = await repository.transaction((tx) => tx.getTelegramUser(USER_ID));
    assert.equal(user.flowState, 'active');
    assert.equal(user.consentAt, null);
    // /start cancels; another /start opens a new intake session.
    const canceled = await route({ ...startUpdate, update_id: 100_002 });
    assert.match(canceled.jobs[0].payload.text, /ارسال لغو شد/);
    user = await repository.transaction((tx) => tx.getTelegramUser(USER_ID));
    assert.equal(user.flowState, 'awaiting_consent');
    const reopened = await route({ ...startUpdate, update_id: 100_010 });
    assert.match(reopened.jobs[0].payload.text, /در حال ارسال/);
    summary = await dispatcher.drain({ limit: 10, maxMs: 4_000 });
    assert.equal(summary.completed, 2);
    user = await repository.transaction((tx) => tx.getTelegramUser(USER_ID));
    assert.equal(user.flowState, 'active');

    // 3) Private content creates an intake job; the copy and card are relayed outbox jobs.
    const contentUpdate = {
      update_id: 100_003,
      message: {
        message_id: 2,
        date: Math.floor(NOW.getTime() / 1000),
        chat: { id: USER_ID, type: 'private' },
        from: { id: USER_ID, is_bot: false },
        text: 'this text must never be persisted',
      },
    };
    const intake = await route(contentUpdate);
    assert.equal(intake.jobs[0].jobType, 'intake_copy');
    summary = await dispatcher.drain({ limit: 10, maxMs: 4_000 });
    assert.ok(summary.completed >= 2);
    assert.ok(fake.calls.some(([name, chatId, fromChatId]) =>
      name === 'copyMessage' && chatId === STAGING_CHAT && String(fromChatId) === String(USER_ID)));

    const submissions = await repository.transaction((tx) => tx.listSubmissions({ limit: 10 }));
    assert.equal(submissions.length, 1);
    const submission = submissions[0];
    assert.equal(submission.state, 'pending_review');
    assert.ok(submission.stagingCardMessageId);
    assert.equal(submission.contentKind, 'text');
    const cardCall = fake.calls.find(([name, chatId, text]) =>
      name === 'sendMenu' && chatId === STAGING_CHAT && String(text).includes('پرونده'));
    assert.ok(cardCall);
    assert.ok(cardCall[3][0][0].callbackData.startsWith('d:approve:'));
    assert.equal(cardCall[3][1][0].url, `tg://user?id=${USER_ID}`);
    assert.ok(fake.calls.some(([name, chatId, text]) => name === 'sendMenu' && String(chatId) === String(USER_ID) && text.includes('در صف بررسی')));

    // Raw user text must not exist anywhere in storage.
    const payloadLeak = await db.query(`
      select count(*)::integer as count from app_private.outbox_jobs
      where payload::text like '%must never be persisted%'
    `);
    assert.equal(payloadLeak.rows[0].count, 0);
    const contentLeak = await db.query(`
      select count(*)::integer as count from app_private.submissions
      where coalesce(content_kind, '') <> 'text'
    `);
    assert.equal(contentLeak.rows[0].count, 0);

    // 4) An allowlisted admin approves from the staging group.
    const approveUpdate = {
      update_id: 100_004,
      callback_query: {
        id: 'cb-approve-1',
        from: { id: ADMIN_TG_ID, is_bot: false, username: 'editor' },
        data: `d:approve:${submission.id}`,
        message: {
          message_id: Number(submission.stagingCardMessageId),
          chat: { id: STAGING_CHAT, type: 'supergroup' },
        },
      },
    };
    const approved = await route(approveUpdate);
    assert.deepEqual(
      approved.jobs.map((job) => job.jobType).sort(),
      ['callback_answer', 'card_update', 'notify'],
    );
    summary = await dispatcher.drain({ limit: 12, maxMs: 4_000 });
    assert.ok(summary.deferred >= 1);
    const decided = await repository.transaction((tx) => tx.getSubmission(submission.id));
    assert.equal(decided.state, 'approved');
    const queue = await repository.transaction((tx) => tx.getOutboxSummary());
    assert.equal(queue.blockedPublish, 1);
    assert.equal(
      queue.recent.find((job) => job.jobType === 'publish')?.lastError,
      'PUBLISH_BLOCKED_OWNER_SESSION',
    );
    assert.ok(fake.calls.some(([name, , text]) =>
      name === 'sendMenu' && String(text).includes('تأیید شد و در صف انتشار')));
    assert.ok(fake.calls.some(([name, , , text]) =>
      name === 'editMenu' && String(text).includes('تأیید شد توسط')));

    // 5) A non-allowlisted user cannot decide.
    const rogueUpdate = {
      update_id: 100_005,
      callback_query: {
        id: 'cb-rogue',
        from: { id: 4_242_424, is_bot: false },
        data: `d:reject:${submission.id}`,
        message: {
          message_id: Number(submission.stagingCardMessageId),
          chat: { id: STAGING_CHAT, type: 'supergroup' },
        },
      },
    };
    const rogue = await route(rogueUpdate);
    assert.equal(rogue.jobs.length, 1);
    assert.equal(rogue.jobs[0].jobType, 'callback_answer');
    summary = await dispatcher.drain({ limit: 4, maxMs: 4_000 });
    assert.equal(summary.completed, 1);
    const afterRogue = await repository.transaction((tx) => tx.getSubmission(submission.id));
    assert.equal(afterRogue.state, 'approved');
    assert.equal(afterRogue.version, 1);

    // 6) Group /publish reply creates a submission without copying the group message.
    const publishCommand = {
      update_id: 100_006,
      message: {
        message_id: 30,
        date: Math.floor(NOW.getTime() / 1000),
        chat: { id: STAGING_CHAT, type: 'supergroup' },
        from: { id: ADMIN_TG_ID, is_bot: false, username: 'editor' },
        text: '/publish',
        reply_to_message: {
          message_id: 31,
          chat: { id: STAGING_CHAT, type: 'supergroup' },
          from: { id: ADMIN_TG_ID, is_bot: false },
          photo: [{ file_id: 'ignored-file-id' }],
        },
      },
    };
    const published = await route(publishCommand);
    assert.equal(published.jobs[0].jobType, 'moderation_card');
    summary = await dispatcher.drain({ limit: 4, maxMs: 4_000 });
    assert.equal(summary.completed, 1);
    const groupSubmissions = await repository.transaction(
      (tx) => tx.listSubmissions({ limit: 10 }),
    );
    assert.equal(groupSubmissions.length, 2);
    assert.equal(
      groupSubmissions.some((item) => item.stagingMessageIds.map(String).includes('31')),
      true,
    );

    // 7) /delete requires a link that matches the configured publish destination.
    const deleteUpdate = {
      update_id: 100_007,
      message: {
        message_id: 40,
        date: Math.floor(NOW.getTime() / 1000),
        chat: { id: STAGING_CHAT, type: 'supergroup' },
        from: { id: ADMIN_TG_ID, is_bot: false },
        text: '/delete https://t.me/c/1009998887776/555',
      },
    };
    const deleteRouted = await route(deleteUpdate);
    assert.equal(deleteRouted.jobs[0].jobType, 'delete');
    summary = await dispatcher.drain({ limit: 4, maxMs: 4_000 });
    assert.ok(summary.completed >= 2);
    assert.ok(fake.calls.some(([name, chatId, messageId]) =>
      name === 'deleteMessage' && chatId === CHANNEL_CHAT && String(messageId) === '555'));

    const wrongLink = await route({
      update_id: 100_008,
      message: {
        message_id: 41,
        date: Math.floor(NOW.getTime() / 1000),
        chat: { id: STAGING_CHAT, type: 'supergroup' },
        from: { id: ADMIN_TG_ID, is_bot: false },
        text: '/delete https://t.me/other_channel/12',
      },
    });
    assert.equal(wrongLink.jobs[0].jobType, 'notify');
    assert.match(wrongLink.jobs[0].payload.text, /مقصد/);
    summary = await dispatcher.drain({ limit: 4, maxMs: 4_000 });
    assert.ok(summary.completed >= 1);

    // 8) Publish jobs are excluded from the interactive inline relay.
    await db.query(
      'update app_private.outbox_jobs set available_at = $1 where job_type = $2 and status = $3',
      [CLOCK(), 'publish', 'pending'],
    );
    const claimedExcluded = await repository.transaction((tx) => tx.claimOutboxJob({
      leaseOwner: 'test-lease',
      now: CLOCK(),
      excludeJobTypes: ['publish'],
    }));
    assert.equal(claimedExcluded, null);
    const claimedAllowed = await repository.transaction((tx) => tx.claimOutboxJob({
      leaseOwner: 'test-lease',
      now: CLOCK(),
    }));
    assert.equal(claimedAllowed.jobType, 'publish');
    await repository.transaction((tx) => tx.deferOutboxJob({
      jobId: claimedAllowed.id,
      availableAt: new Date(CLOCK().getTime() + 300_000),
      lastError: 'PUBLISH_BLOCKED_OWNER_SESSION',
      now: CLOCK(),
    }));

    // 9) User message rate limits stop intake floods.
    let acceptedJobs = 0;
    for (let index = 0; index < 30; index += 1) {
      const flooded = await route({
        update_id: 200_000 + index,
        message: {
          message_id: 100 + index,
          date: Math.floor(NOW.getTime() / 1000),
          chat: { id: USER_ID, type: 'private' },
          from: { id: USER_ID, is_bot: false },
          text: `flood ${index}`,
        },
      });
      acceptedJobs += flooded.jobs.filter((job) => job.jobType === 'intake_copy').length;
    }
    // Three distinct /start messages plus the earlier content consume four slots.
    assert.equal(acceptedJobs, 20);

    // A different sender can cancel without enqueuing content, then submit an album.
    const other = 555_002;
    const otherMessage = (updateId, messageId, fields) => ({
      update_id: updateId,
      message: { message_id: messageId, chat: { id: other, type: 'private' },
        from: { id: other, is_bot: false }, ...fields },
    });
    await route(otherMessage(300_001, 1, { text: '/start' }));
    await route(otherMessage(300_002, 2, { text: '/start' }));
    const ignored = await route(otherMessage(300_003, 3, { sticker: { file_id: 'x' } }));
    assert.equal(ignored.jobs.some((job) => job.jobType === 'intake_copy'), false);
    await route(otherMessage(300_004, 4, { text: '/start' }));
    const firstAlbum = await route(otherMessage(300_005, 5, {
      media_group_id: 'test-album', photo: [{ file_id: 'x' }],
    }));
    const secondAlbum = await route(otherMessage(300_006, 6, {
      media_group_id: 'test-album', video: { file_id: 'y' },
    }));
    assert.equal(firstAlbum.jobs.filter((job) => job.jobType === 'notify').length, 1);
    assert.equal(secondAlbum.jobs.filter((job) => job.jobType === 'notify').length, 0);
    await dispatcher.drain({ limit: 100, maxMs: 4_000 });
    assert.ok(fake.calls.some(([method, chat, from, ids]) => method === 'copyMessages'
      && chat === STAGING_CHAT && String(from) === String(other)
      && JSON.stringify(ids) === JSON.stringify(['5', '6'])));

    // 10) Owner session lifecycle stores metadata and ciphertext references only.
    const ownerSecretId = await repository.transaction((tx) => tx.createOwnerVaultSecret({
      secret: 'encrypted-session-ciphertext-placeholder',
      description: 'Flow test session',
    }));
    await repository.transaction((tx) => tx.connectOwnerSession({
      ownerUserId: 777_001,
      vaultSecretId: ownerSecretId,
      connectedAt: NOW,
    }));
    let owner = await repository.transaction((tx) => tx.getOwnerSession());
    assert.equal(owner.status, 'connected');
    assert.equal(owner.hasSession, true);
    assert.equal(owner.ownerUserId, '777001');
    await repository.transaction((tx) => tx.disconnectOwnerSession({ status: 'revoked', disconnectedAt: NOW }));
    owner = await repository.transaction((tx) => tx.getOwnerSession());
    assert.equal(owner.status, 'revoked');
    assert.equal(owner.hasSession, false);
    const remainingSecrets = await db.query('select count(*)::integer as count from vault.secrets');
    assert.equal(remainingSecrets.rows[0].count, 1);

    // 11) No raw content or secrets leaked into audit metadata.
    const audits = await db.query('select action, metadata from app_private.audit_events');
    for (const row of audits.rows) {
      assert.equal(JSON.stringify(row.metadata).includes('flood'), false);
      assert.equal(JSON.stringify(row.metadata).includes('token'), false);
    }
  } finally {
    await repository.close();
  }
});
