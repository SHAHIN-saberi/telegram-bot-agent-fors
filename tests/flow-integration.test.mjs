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
import { createTelegramWebhookSecret } from '../src/security/webhook-secret.mjs';
import { processTelegramUpdate } from '../src/services/update-router.mjs';
import { createOutboxDispatcher } from '../src/services/outbox-dispatcher.mjs';
import { TelegramBotApiError } from '../src/integrations/telegram-bot-api.mjs';

const CORE_URL = new URL('../db/migrations/202612010001_core.sql', import.meta.url);
const ROLE_URL = new URL('../db/migrations/202612010002_runtime_role.sql', import.meta.url);
const FLOW_URL = new URL('../db/migrations/202612010003_flow.sql', import.meta.url);
const OWNER_FORWARD_URL = new URL('../db/migrations/202612070001_owner_forward.sql', import.meta.url);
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

function createFakeTelegram({ channelCopyError = null } = {}) {
  const calls = [];
  let nextMessageId = 7_000;
  const api = {
    calls,
    async sendMenu({ chatId, text, buttons, replyToMessageId = null }) {
      calls.push(['sendMenu', chatId, text, buttons, replyToMessageId]);
      nextMessageId += 1;
      return { chatId, messageId: String(nextMessageId) };
    },
    async editMenu({ chatId, messageId, text, buttons }) {
      calls.push(['editMenu', chatId, messageId, text, buttons]);
      return { chatId, messageId: String(messageId) };
    },
    async editMessageReplyMarkup({ chatId, messageId, buttons }) {
      calls.push(['editMessageReplyMarkup', chatId, messageId, buttons]);
      return { chatId, messageId: String(messageId) };
    },
    async answerCallback(callbackId) {
      calls.push(['answerCallback', callbackId]);
    },
    async copyMessage({ chatId, fromChatId, messageId, buttons = null }) {
      calls.push(['copyMessage', chatId, fromChatId, messageId, buttons]);
      if (channelCopyError && String(chatId) === CHANNEL_CHAT) throw channelCopyError();
      nextMessageId += 1;
      return { chatId, messageId: String(nextMessageId) };
    },
    async copyMessages({ chatId, fromChatId, messageIds }) {
      if (channelCopyError && String(chatId) === CHANNEL_CHAT) throw channelCopyError();
      const copied = messageIds.map(() => String((nextMessageId += 1)));
      calls.push(['copyMessages', chatId, fromChatId, messageIds, copied]);
      return copied;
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
        || sql.includes("values ('202612010003_flow'")
        || sql.includes("values ('202612070001_owner_forward'");
      return isMigration && parameters.length === 0 ? db.exec(sql) : db.query(sql, parameters);
    },
  };
  await runCoreMigration(migrationClient, await readFile(CORE_URL, 'utf8'));
  await runRuntimeRoleMigration(migrationClient, await readFile(ROLE_URL, 'utf8'), 'R'.repeat(48));
  await runFlowMigration(migrationClient, await readFile(FLOW_URL, 'utf8'));
  await runOwnerForwardMigration(migrationClient, await readFile(OWNER_FORWARD_URL, 'utf8'));
  return db;
}

async function seedBot(repository, db) {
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
  return admin;
}

test('start, intake, moderation and channel publish persist end to end without raw content', async () => {
  const db = await setupDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  const fake = createFakeTelegram();
  const secret = createTelegramWebhookSecret();
  const routerConfig = { rateLimitSecret: RATE_LIMIT_SECRET, env: {} };
  const dispatcher = createOutboxDispatcher({
    repository,
    telegramFactory: () => fake,
    mtproto: null,
    env: {},
    now: CLOCK,
  });

  try {
    const admin = await seedBot(repository, db);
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

    const route = (update, updateNow = () => NOW, config = routerConfig) => processTelegramUpdate({
      receivedSecret: secret,
      expectedSecret: secret,
      update,
      repository,
      config,
      now: updateNow,
    });

    // 1) /start toggles sending mode; there is no rules/consent step and duplicates never toggle it.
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
    assert.equal(started.jobs[0].payload.text, 'در حال ارسال پیام به crush\n\nبرای لغو ارسال /start');
    const duplicateStart = await route(startUpdate);
    assert.equal(duplicateStart.duplicate, true);

    let summary = await dispatcher.drain({ limit: 10, maxMs: 4_000 });
    assert.equal(summary.claimed, 1);
    assert.equal(summary.completed, 1);
    assert.equal(fake.calls[0][0], 'sendMenu');
    assert.match(fake.calls[0][2], /در حال ارسال پیام به crush/);
    let user = await repository.transaction((tx) => tx.getTelegramUser(USER_ID));
    assert.equal(user.flowState, 'active');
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

    // 1b) Buttons of the removed consent/menu flow only get an expiry answer.
    const legacy = await route({
      update_id: 100_011,
      callback_query: {
        id: 'cb-legacy-consent',
        from: { id: USER_ID, is_bot: false },
        data: 'c:accept',
        message: { message_id: 5, chat: { id: USER_ID, type: 'private' } },
      },
    });
    assert.equal(legacy.jobs.length, 1);
    assert.equal(legacy.jobs[0].jobType, 'callback_answer');
    assert.match(legacy.jobs[0].payload.text, /دیگر فعال نیست/);

    // 2) Private content creates an intake job; nothing is confirmed before the copy.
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
    assert.deepEqual(intake.jobs.map((job) => job.jobType), ['intake_copy']);
    summary = await dispatcher.drain({ limit: 10, maxMs: 4_000 });
    assert.ok(summary.completed >= 1);
    const copyCall = fake.calls.find(([name, chatId, fromChatId]) =>
      name === 'copyMessage' && chatId === STAGING_CHAT && String(fromChatId) === String(USER_ID));
    assert.ok(copyCall, 'the content is copied into the review group');
    // The anonymous copy carries the decision keyboard and the sender profile link.
    const keyboard = copyCall[4];
    assert.equal(keyboard[0][0].text, '✓ تأیید و ارسال به کانال');
    assert.equal(keyboard[0][1].text, '✗ رد');
    assert.equal(keyboard[1][0].url, `tg://user?id=${USER_ID}`);
    assert.equal(keyboard[1][1].url, 'https://t.me/alice');
    assert.ok(fake.calls.some(([name, chatId, text]) =>
      name === 'sendMenu' && String(chatId) === String(USER_ID) && text === 'پیام ارسال شد'));

    const submissions = await repository.transaction((tx) => tx.listSubmissions({ limit: 10 }));
    assert.equal(submissions.length, 1);
    const submission = submissions[0];
    assert.equal(submission.state, 'pending_review');
    assert.ok(submission.stagingCardMessageId);
    assert.equal(submission.contentKind, 'text');
    // The card is the copied message itself: no second card message is sent.
    assert.equal(String(submission.stagingCardMessageId), String(submission.stagingMessageIds[0]));
    assert.equal(fake.calls.some(([name, chatId, text]) =>
      name === 'sendMenu' && chatId === STAGING_CHAT && String(text).includes('پرونده')), false);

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

    // 3) An allowlisted admin approves from the staging group; the bot publishes at once.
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
    assert.equal(summary.failed, 0);
    assert.equal(summary.uncertain, 0);
    const decided = await repository.transaction((tx) => tx.getSubmission(submission.id));
    assert.equal(decided.state, 'published');
    const queue = await repository.transaction((tx) => tx.getOutboxSummary());
    assert.equal(queue.blockedPublish, 0);
    // The channel receives a copy of the review-group message, never of the private chat.
    assert.ok(fake.calls.some(([name, chatId, fromChatId]) =>
      name === 'copyMessage' && chatId === CHANNEL_CHAT && fromChatId === STAGING_CHAT));
    assert.equal(fake.calls.some(([name, chatId, fromChatId]) =>
      name === 'copyMessage' && chatId === CHANNEL_CHAT && String(fromChatId) === String(USER_ID)), false);
    assert.ok(fake.calls.some(([name, , text]) =>
      name === 'sendMenu' && String(text) === 'پیام شما تأیید شد و در کانال منتشر می‌شود.'));
    assert.ok(fake.calls.some(([name, , text]) =>
      name === 'sendMenu' && String(text) === 'پیام شما در کانال منتشر شد ✅'));
    const markupEdits = fake.calls.filter(([name]) => name === 'editMessageReplyMarkup');
    assert.equal(markupEdits.length, 2);
    assert.equal(markupEdits[0][3][0][0].text, '✅ تأیید شد');
    assert.equal(markupEdits[1][3][0][0].text, '✅ منتشر شد');
    assert.equal(markupEdits[1][3][1][0].url, `tg://user?id=${USER_ID}`);

    // 4) A user who is neither allowlisted nor proven to administer the group cannot decide.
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
    assert.equal(afterRogue.state, 'published');

    // 5) Group /publish reply creates a submission with a separate card replying to it.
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
    const groupCard = fake.calls.find(([name, chatId, text]) =>
      name === 'sendMenu' && chatId === STAGING_CHAT && String(text).includes('پرونده'));
    assert.ok(groupCard);
    assert.equal(String(groupCard[4]), '31', 'the card replies to the group message');
    assert.ok(groupCard[3][0][0].callbackData.startsWith('d:approve:'));
    const groupSubmissions = await repository.transaction(
      (tx) => tx.listSubmissions({ limit: 10 }),
    );
    assert.equal(groupSubmissions.length, 2);
    assert.equal(
      groupSubmissions.some((item) => item.stagingMessageIds.map(String).includes('31')),
      true,
    );

    // 6) /delete requires a link that matches the configured publish destination.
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

    // 7) The claim query can still exclude job types; the inline relay no longer needs it.
    await db.query(
      `insert into app_private.outbox_jobs (dedupe_key, job_type, payload, available_at, priority)
       values ('publish:excluded-test', 'publish', jsonb_build_object('submissionId', '00000000-0000-4000-8000-000000000000'), $1, 0)`,
      [CLOCK()],
    );
    const claimedExcluded = await repository.transaction((tx) => tx.claimOutboxJob({
      leaseOwner: 'test-lease',
      now: CLOCK(),
      excludeJobTypes: ['publish'],
    }));
    assert.notEqual(claimedExcluded?.jobType, 'publish');
    if (claimedExcluded) {
      await repository.transaction((tx) => tx.failOutboxJob({
        jobId: claimedExcluded.id,
        lastError: 'TEST_CLEANUP',
        giveUp: true,
        now: CLOCK(),
      }));
    }
    const claimedAllowed = await repository.transaction((tx) => tx.claimOutboxJob({
      leaseOwner: 'test-lease',
      now: CLOCK(),
    }));
    assert.equal(claimedAllowed.jobType, 'publish');
    await repository.transaction((tx) => tx.failOutboxJob({
      jobId: claimedAllowed.id,
      lastError: 'TEST_CLEANUP',
      giveUp: true,
      now: CLOCK(),
    }));

    // 8) User message rate limits stop intake floods.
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

    // 9) A different sender can cancel without enqueuing content, then submit an album.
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
      media_group_id: 'test-album', video: [{ file_id: 'y' }],
    }));
    // No confirmation before the album is really copied.
    assert.deepEqual(firstAlbum.jobs.map((job) => job.jobType), []);
    assert.deepEqual(secondAlbum.jobs.map((job) => job.jobType), []);
    await dispatcher.drain({ limit: 100, maxMs: 4_000 });
    const albumCopy = fake.calls.find(([method, chat, from, ids]) => method === 'copyMessages'
      && chat === STAGING_CHAT && String(from) === String(other)
      && JSON.stringify(ids) === JSON.stringify(['5', '6']));
    assert.ok(albumCopy, 'the album is copied as one unit');
    assert.ok(fake.calls.some(([name, chatId, text]) =>
      name === 'sendMenu' && String(chatId) === String(other) && text === 'پیام ارسال شد'));
    const albumCard = fake.calls.find(([name, chatId, text]) =>
      name === 'sendMenu' && chatId === STAGING_CHAT && String(text).includes('آلبوم'));
    assert.ok(albumCard, 'an album gets its own card');
    assert.equal(String(albumCard[4]), String(albumCopy[4][0]), 'the album card replies to the first album item');
    assert.ok(albumCard[3][0][0].callbackData.startsWith('d:approve:'));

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

test('environment destinations and review-group admins run the whole flow without the panel', async () => {
  const db = await setupDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  const fake = createFakeTelegram();
  const secret = createTelegramWebhookSecret();
  const env = {
    TELEGRAM_MODERATION_CHAT_ID: STAGING_CHAT,
    TELEGRAM_PUBLISH_CHAT_ID: CHANNEL_CHAT,
  };
  const dispatcher = createOutboxDispatcher({
    repository,
    telegramFactory: () => fake,
    mtproto: null,
    env,
    now: CLOCK,
  });

  try {
    await seedBot(repository, db);
    // No destination binding and no telegram_admins row exist at all.
    const bindings = await repository.transaction((tx) => tx.listDestinationBindings());
    assert.equal(bindings.length, 0);

    const route = (update, config = { rateLimitSecret: RATE_LIMIT_SECRET, env }) =>
      processTelegramUpdate({
        receivedSecret: secret, expectedSecret: secret, update, repository, config, now: () => NOW,
      });

    await route({
      update_id: 400_001,
      message: { message_id: 1, chat: { id: USER_ID, type: 'private' },
        from: { id: USER_ID, is_bot: false }, text: '/start' },
    });
    const intake = await route({
      update_id: 400_002,
      message: { message_id: 2, chat: { id: USER_ID, type: 'private' },
        from: { id: USER_ID, is_bot: false }, text: 'hello' },
    });
    assert.deepEqual(intake.jobs.map((job) => job.jobType), ['intake_copy']);
    await dispatcher.drain({ limit: 10, maxMs: 4_000 });
    const [submission] = await repository.transaction((tx) => tx.listSubmissions({ limit: 1 }));
    assert.ok(fake.calls.some(([name, chatId]) => name === 'copyMessage' && chatId === STAGING_CHAT));

    // The presser is not in telegram_admins but Telegram proved they administer the group.
    const groupAdminId = 8_080_808;
    const approved = await route({
      update_id: 400_003,
      callback_query: {
        id: 'cb-group-admin',
        from: { id: groupAdminId, is_bot: false, first_name: 'Sara' },
        data: `d:approve:${submission.id}`,
        message: {
          message_id: Number(submission.stagingCardMessageId),
          chat: { id: STAGING_CHAT, type: 'supergroup' },
        },
      },
    }, {
      rateLimitSecret: RATE_LIMIT_SECRET,
      env,
      groupAdmin: { chatId: STAGING_CHAT, userId: String(groupAdminId), status: 'administrator' },
    });
    assert.deepEqual(
      approved.jobs.map((job) => job.jobType).sort(),
      ['callback_answer', 'card_update', 'notify'],
    );
    await dispatcher.drain({ limit: 12, maxMs: 4_000 });
    const decided = await repository.transaction((tx) => tx.getSubmission(submission.id));
    assert.equal(decided.state, 'published');
    assert.ok(fake.calls.some(([name, chatId]) => name === 'copyMessage' && chatId === CHANNEL_CHAT));
    // A stale or foreign assertion must not authorize anything.
    const foreign = await route({
      update_id: 400_004,
      callback_query: {
        id: 'cb-foreign-assertion',
        from: { id: groupAdminId, is_bot: false, first_name: 'Sara' },
        data: `d:reject:${submission.id}`,
        message: {
          message_id: Number(submission.stagingCardMessageId),
          chat: { id: STAGING_CHAT, type: 'supergroup' },
        },
      },
    }, {
      rateLimitSecret: RATE_LIMIT_SECRET,
      env,
      groupAdmin: { chatId: STAGING_CHAT, userId: '999', status: 'administrator' },
    });
    assert.deepEqual(foreign.jobs.map((job) => job.jobType), ['callback_answer']);
    assert.match(foreign.jobs[0].payload.text, /مجاز/);
  } finally {
    await repository.close();
  }
});

test('a rejected copy tells the sender, and a channel without posting rights stays retryable', async () => {
  const db = await setupDatabase();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  const secret = createTelegramWebhookSecret();
  const env = {
    TELEGRAM_MODERATION_CHAT_ID: STAGING_CHAT,
    TELEGRAM_PUBLISH_CHAT_ID: CHANNEL_CHAT,
  };
  const blocked = () => new TelegramBotApiError('TELEGRAM_REQUEST_REJECTED', {
    status: 403, description: 'Bad Request: not enough rights to send messages',
  });
  const fake = createFakeTelegram({ channelCopyError: blocked });
  const dispatcher = createOutboxDispatcher({
    repository,
    telegramFactory: () => fake,
    mtproto: null,
    env,
    now: CLOCK,
  });

  try {
    await seedBot(repository, db);
    const route = (update, config = { rateLimitSecret: RATE_LIMIT_SECRET, env }) =>
      processTelegramUpdate({
        receivedSecret: secret, expectedSecret: secret, update, repository, config, now: () => NOW,
      });

    await route({
      update_id: 500_001,
      message: { message_id: 1, chat: { id: USER_ID, type: 'private' },
        from: { id: USER_ID, is_bot: false }, text: '/start' },
    });
    await route({
      update_id: 500_002,
      message: { message_id: 2, chat: { id: USER_ID, type: 'private' },
        from: { id: USER_ID, is_bot: false }, text: 'first' },
    });
    await dispatcher.drain({ limit: 10, maxMs: 4_000 });
    const [submission] = await repository.transaction((tx) => tx.listSubmissions({ limit: 1 }));

    await route({
      update_id: 500_003,
      callback_query: {
        id: 'cb-approve-blocked',
        from: { id: 7_070_707, is_bot: false, first_name: 'Owner' },
        data: `d:approve:${submission.id}`,
        message: {
          message_id: Number(submission.stagingCardMessageId),
          chat: { id: STAGING_CHAT, type: 'supergroup' },
        },
      },
    }, {
      rateLimitSecret: RATE_LIMIT_SECRET,
      env,
      groupAdmin: { chatId: STAGING_CHAT, userId: '7070707', status: 'creator' },
    });
    let summary = await dispatcher.drain({ limit: 12, maxMs: 4_000 });
    assert.equal(summary.deferred, 1);
    assert.equal(summary.failed, 0);
    const queue = await repository.transaction((tx) => tx.getOutboxSummary());
    assert.equal(queue.blockedPublish, 1);
    assert.equal(
      queue.recent.find((job) => job.jobType === 'publish')?.lastError,
      'PUBLISH_BLOCKED_BOT_RIGHTS',
    );
    assert.ok(fake.calls.some(([name, chatId, text]) =>
      name === 'sendMenu' && chatId === STAGING_CHAT && String(text).includes('اجازهٔ ارسال ندارد')));
    const state = await repository.transaction((tx) => tx.getSubmission(submission.id));
    assert.equal(state.state, 'publishing');

    // A copy that Telegram rejects for the review group is reported to the sender.
    fake.copyMessage = async () => {
      throw new TelegramBotApiError('TELEGRAM_REQUEST_REJECTED', {
        status: 400, description: 'Bad Request: chat not found',
      });
    };
    const other = 555_003;
    await route({
      update_id: 500_004,
      message: { message_id: 1, chat: { id: other, type: 'private' },
        from: { id: other, is_bot: false }, text: '/start' },
    });
    await route({
      update_id: 500_005,
      message: { message_id: 2, chat: { id: other, type: 'private' },
        from: { id: other, is_bot: false }, text: 'second' },
    });
    summary = await dispatcher.drain({ limit: 10, maxMs: 4_000 });
    assert.equal(summary.failed, 1);
    assert.ok(fake.calls.some(([name, chatId, text]) =>
      name === 'sendMenu' && String(chatId) === String(other)
      && text === 'مشکلی هست. مجدداً بعد از کمی وقت دوباره تست کنید.'));
    assert.equal(fake.calls.some(([name, chatId, text]) =>
      name === 'sendMenu' && String(chatId) === String(other) && text === 'پیام ارسال شد'), false);
  } finally {
    await repository.close();
  }
});
