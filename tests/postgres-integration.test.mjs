import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { runCoreMigration, runFlowMigration, runRuntimeRoleMigration } from '../db/migrate.mjs';
import { configureDestination } from '../src/services/destination-service.mjs';
import { decideSubmissionForPanel } from '../src/services/submission-decision-service.mjs';
import { ingestTelegramUpdate } from '../src/services/telegram-update-ingestion.mjs';
import { processTelegramUpdate } from '../src/services/update-router.mjs';
import { createOutboxDispatcher } from '../src/services/outbox-dispatcher.mjs';
import { PostgresRepository } from '../src/repositories/postgres-repository.mjs';
import { createTelegramWebhookSecret } from '../src/security/webhook-secret.mjs';

const MIGRATION_URL = new URL('../db/migrations/202612010001_core.sql', import.meta.url);
const RUNTIME_ROLE_MIGRATION_URL = new URL('../db/migrations/202612010002_runtime_role.sql', import.meta.url);
const FLOW_MIGRATION_URL = new URL('../db/migrations/202612010003_flow.sql', import.meta.url);
const NOW = new Date('2026-12-01T10:00:00.000Z');
const RATE_LIMIT_SECRET = 'test_rate_limit_secret_value_1234567890';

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

test('full migration and repository contracts work against an isolated PostgreSQL WASM database', async () => {
  const db = new PGlite();
  const repository = new PostgresRepository({ pool: pgCompatiblePool(db) });
  try {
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
        new_secret text, new_name text default null,
        new_description text default '', new_key_id uuid default null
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
    const migrationTemplate = await readFile(MIGRATION_URL, 'utf8');
    const migrationClient = {
      query(sql, parameters = []) {
        const isMigration = sql.includes('create schema if not exists app_private;')
          || sql.includes('create role telegram_panel_runtime login')
          || sql.includes("values ('202612010003_flow'");
        return isMigration && parameters.length === 0 ? db.exec(sql) : db.query(sql, parameters);
      },
    };
    await db.exec('create schema app_private; create table app_private.legacy_table (id integer);');
    await assert.rejects(runCoreMigration(migrationClient, migrationTemplate), {
      code: 'MIGRATION_STATE_UNTRACKED',
    });
    await db.exec('drop schema app_private cascade;');
    const invalidTemplate = migrationTemplate.replace(
      'create schema if not exists app_private;',
      'create schema if not exists app_private;\nselect 1 / 0;',
    );
    await assert.rejects(runCoreMigration(migrationClient, invalidTemplate), {
      code: 'MIGRATION_FAILED',
    });
    const rolledBack = await db.query("select to_regclass('app_private.schema_migrations') as ledger");
    assert.equal(rolledBack.rows[0].ledger, null);
    assert.equal(await runCoreMigration(migrationClient, migrationTemplate), 'applied');
    assert.equal(await runCoreMigration(migrationClient, migrationTemplate), 'already_applied');
    await assert.rejects(runCoreMigration(migrationClient, `${migrationTemplate}\n-- changed after apply\n`), {
      code: 'MIGRATION_CHECKSUM_MISMATCH',
    });
    const runtimeRoleTemplate = await readFile(RUNTIME_ROLE_MIGRATION_URL, 'utf8');
    const flowTemplateEarly = await readFile(FLOW_MIGRATION_URL, 'utf8');
    await assert.rejects(runFlowMigration(migrationClient, flowTemplateEarly), {
      code: 'MIGRATION_SEQUENCE_UNSUPPORTED',
    });
    await assert.rejects(runRuntimeRoleMigration(migrationClient, runtimeRoleTemplate, 'short'), {
      code: 'RUNTIME_DATABASE_PASSWORD_INVALID',
    });
    assert.equal(await runRuntimeRoleMigration(migrationClient, runtimeRoleTemplate, 'R'.repeat(48)), 'applied');
    assert.equal(await runRuntimeRoleMigration(migrationClient, runtimeRoleTemplate, 'R'.repeat(48)), 'already_applied');
    await assert.rejects(runRuntimeRoleMigration(migrationClient, `${runtimeRoleTemplate}\n-- changed after apply\n`, 'R'.repeat(48)), {
      code: 'MIGRATION_CHECKSUM_MISMATCH',
    });
    assert.equal(await runCoreMigration(migrationClient, migrationTemplate), 'already_applied');

    const flowTemplate = await readFile(FLOW_MIGRATION_URL, 'utf8');
    assert.equal(await runFlowMigration(migrationClient, flowTemplate), 'applied');
    assert.equal(await runFlowMigration(migrationClient, flowTemplate), 'already_applied');
    await assert.rejects(runFlowMigration(migrationClient, `${flowTemplate}\n-- changed\n`), {
      code: 'MIGRATION_CHECKSUM_MISMATCH',
    });

    await db.exec('set role telegram_panel_runtime');
    const runtimeRole = await db.query(`
      select current_user as name, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
      from pg_catalog.pg_roles where rolname = current_user
    `);
    assert.deepEqual(runtimeRole.rows[0], {
      name: 'telegram_panel_runtime',
      rolcanlogin: true,
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
      rolbypassrls: false,
    });
    await assert.rejects(db.query('select count(*) from app_private.schema_migrations'));
    await assert.rejects(db.query('select count(*) from vault.decrypted_secrets'));
    const orphanedSecretId = await repository.createVaultSecret({
      secret: 'fake-test-token',
      name: 'telegram_bot_token',
      description: 'Isolated integration-test secret',
    });
    await repository.deleteVaultSecret(orphanedSecretId);
    await db.exec('reset role');
    const vaultSecretCount = await db.query('select count(*)::integer as count from vault.secrets');
    assert.equal(vaultSecretCount.rows[0].count, 0);
    await db.exec('set role telegram_panel_runtime');

    const account = await repository.transaction(async (transaction) => {
      await transaction.acquireBootstrapLock();
      assert.equal(await transaction.countAdminAccounts(), 0);
      const created = await transaction.createAdminAccount({ username: 'owner-admin', passwordHash: 'x'.repeat(64) });
      await transaction.appendAudit({
        actorAdminId: null,
        action: 'admin.bootstrap',
        resourceType: 'admin_account',
        resourceId: created.id,
        metadata: { role: 'superadmin' },
      });
      return created;
    });
    assert.equal(account.id.length, 36);
    assert.equal(account.username, 'owner-admin');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await repository.transaction((transaction) => transaction.recordAdminLoginFailure({ adminId: account.id, now: NOW }));
    }
    let storedAccount = await repository.getAdminByUsername('owner-admin');
    assert.equal(storedAccount.failedLoginAttempts, 8);
    assert.equal(storedAccount.lockedUntil, '2026-12-01T10:15:00.000Z');
    await repository.transaction((transaction) => transaction.clearAdminLoginFailures(account.id, NOW));
    storedAccount = await repository.getAdminByUsername('owner-admin');
    assert.equal(storedAccount.failedLoginAttempts, 0);
    assert.equal(storedAccount.lockedUntil, null);

    const sessionTokenHash = Buffer.alloc(32, 21);
    const csrfTokenHash = Buffer.alloc(32, 22);
    await repository.transaction((transaction) => transaction.insertAdminSession({
      sessionTokenHash,
      csrfTokenHash,
      adminId: account.id,
      authLevel: 'password',
      expiresAt: '2026-12-01T10:10:00.000Z',
    }));
    let session = await repository.getAdminSession(sessionTokenHash, NOW);
    assert.equal(session.username, 'owner-admin');
    assert.equal(session.authLevel, 'password');
    assert.equal(session.mustRotateCredentials, true);
    assert.equal(session.csrfTokenHash.equals(csrfTokenHash), true);

    await repository.transaction((transaction) => transaction.updateAdminCredentials({
      adminId: account.id,
      username: 'owner-admin',
      passwordHash: 'y'.repeat(64),
      updatedAt: NOW,
    }));
    await repository.transaction((transaction) => transaction.updateAdminSession({
      sessionTokenHash,
      authLevel: 'enrollment',
      expiresAt: '2026-12-01T10:10:00.000Z',
      now: NOW,
    }));

    const challenge = 'A'.repeat(43);
    await repository.transaction((transaction) => transaction.insertWebAuthnChallenge({
      challenge,
      adminId: account.id,
      sessionTokenHash,
      ceremony: 'registration',
      expectedOrigin: 'https://panel.example.vercel.app',
      rpId: 'panel.example.vercel.app',
      expiresAt: '2026-12-01T10:02:00.000Z',
    }));
    const challengeRecord = await repository.getWebAuthnChallenge({
      challenge,
      adminId: account.id,
      sessionTokenHash,
      ceremony: 'registration',
      now: NOW,
    });
    assert.equal(challengeRecord.expectedOrigin, 'https://panel.example.vercel.app');
    await repository.transaction((transaction) => transaction.insertWebAuthnCredential({
      credentialId: 'Y3JlZGVudGlhbC1wcmltYXJ5',
      adminId: account.id,
      publicKey: Buffer.alloc(65, 4),
      signCount: 0,
      transports: ['internal'],
      label: 'Primary passkey',
      credentialDeviceType: 'singleDevice',
      credentialBackedUp: false,
    }));
    await repository.transaction((transaction) => transaction.consumeWebAuthnChallenge({
      challenge,
      adminId: account.id,
      sessionTokenHash,
      ceremony: 'registration',
      consumedAt: NOW,
    }));
    assert.equal(await repository.getWebAuthnChallenge({
      challenge,
      adminId: account.id,
      sessionTokenHash,
      ceremony: 'registration',
      now: NOW,
    }), null);
    await repository.transaction((transaction) => transaction.insertWebAuthnCredential({
      credentialId: 'Y3JlZGVudGlhbC1iYWNrdXA',
      adminId: account.id,
      publicKey: Buffer.alloc(65, 5),
      signCount: 0,
      transports: ['usb'],
      label: 'Independent backup',
      credentialDeviceType: 'multiDevice',
      credentialBackedUp: true,
    }));
    const credentials = await repository.getWebAuthnCredentials(account.id);
    assert.equal(credentials.length, 2);
    assert.equal(credentials[1].credentialDeviceType, 'multiDevice');
    await repository.transaction((transaction) => transaction.setAdminBackupPasskeyRequirement(account.id, false));
    await repository.transaction((transaction) => transaction.updateWebAuthnCredentialAfterAuthentication({
      credentialId: 'Y3JlZGVudGlhbC1wcmltYXJ5',
      adminId: account.id,
      previousSignCount: 0,
      newSignCount: 1,
      lastUsedAt: NOW,
      credentialDeviceType: 'singleDevice',
      credentialBackedUp: false,
    }));

    const rateLimitHash = Buffer.alloc(32, 33);
    assert.equal(await repository.isAuthRateLimited(rateLimitHash, NOW), false);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await repository.transaction((transaction) => transaction.setAuthRateLimit({ bucketHash: rateLimitHash, now: NOW }));
    }
    assert.equal(await repository.isAuthRateLimited(rateLimitHash, NOW), true);
    await repository.transaction((transaction) => transaction.clearAuthRateLimit(rateLimitHash));
    assert.equal(await repository.isAuthRateLimited(rateLimitHash, NOW), false);

    await repository.transaction((transaction) => transaction.updateAdminSession({
      sessionTokenHash,
      authLevel: 'full',
      expiresAt: '2026-12-01T18:00:00.000Z',
      stepUpVerifiedAt: NOW,
      now: NOW,
    }));
    session = await repository.getAdminSession(sessionTokenHash, NOW);
    assert.equal(session.authLevel, 'full');
    assert.equal(session.mustRotateCredentials, false);
    assert.equal(session.mustEnrollBackupPasskey, false);
    assert.equal(session.stepUpVerifiedAt, NOW.toISOString());

    const secret = createTelegramWebhookSecret();
    const update = {
      update_id: 900_001,
      channel_post: {
        message_id: 77,
        date: 1_765_000_000,
        text: 'this text is deliberately not persisted',
        chat: { id: -1_001_234_567_890, type: 'channel', title: 'Staging', username: 'staging_feed' },
      },
    };
    assert.deepEqual(await ingestTelegramUpdate({
      receivedSecret: secret,
      expectedSecret: secret,
      update,
      repository,
      now: () => NOW,
    }), { accepted: true, duplicate: false, knownChat: true });
    assert.deepEqual(await ingestTelegramUpdate({
      receivedSecret: secret,
      expectedSecret: secret,
      update,
      repository,
      now: () => NOW,
    }), { accepted: true, duplicate: true, knownChat: false });

    const known = await repository.getKnownChat('-1001234567890');
    assert.equal(known.chatId, '-1001234567890');
    assert.equal(known.chatType, 'channel');
    assert.deepEqual(known.evidenceUpdateTypes, ['channel_post']);
    assert.equal(known.lastSeenUpdateId, '900001');

    await repository.transaction(async (transaction) => {
      await transaction.insertUpdateOnce({
        updateId: '900000',
        updateType: 'my_chat_member',
        payloadSha256: Buffer.alloc(32, 3),
        receivedAt: '2026-12-01T09:59:00.000Z',
      });
      await transaction.upsertKnownChat({
        chatId: known.chatId,
        chatType: 'channel',
        title: 'stale title',
        username: 'stale_username',
        evidenceUpdateTypes: ['my_chat_member'],
        botStatus: 'left',
        canPostMessages: false,
        lastSeenUpdateId: '900000',
        lastSeenAt: '2026-12-01T09:59:00.000Z',
        active: false,
      });
      await transaction.markUpdateProcessed('900000', '2026-12-01T09:59:00.000Z');
    });
    const afterOutOfOrderUpdate = await repository.getKnownChat(known.chatId);
    assert.equal(afterOutOfOrderUpdate.title, 'Staging');
    assert.equal(afterOutOfOrderUpdate.username, 'staging_feed');
    assert.equal(afterOutOfOrderUpdate.active, true);
    assert.equal(afterOutOfOrderUpdate.lastSeenUpdateId, '900001');
    assert.deepEqual(afterOutOfOrderUpdate.evidenceUpdateTypes, ['channel_post', 'my_chat_member']);

    const actor = {
      adminId: account.id,
      authLevel: 'full',
      role: 'superadmin',
      active: true,
      stepUpVerifiedAt: NOW.toISOString(),
    };
    const destination = await configureDestination({
      actor,
      environment: 'staging',
      purpose: 'publish',
      chatId: known.chatId,
      expectedBotUserId: '987654',
      telegram: {
        async getChat() {
          return { id: known.chatId, type: 'channel', title: 'Staging', username: 'staging_feed' };
        },
        async getChatMember() {
          return { userId: '987654', status: 'administrator', canPostMessages: true };
        },
      },
      repository,
      now: () => NOW,
    });
    assert.equal(destination.chatId, known.chatId);

    const bindings = await db.query(`
      select environment, purpose, chat_id::text, changed_by::text, mtproto_peer_id, send_as_verified_at
      from app_private.destination_bindings
    `);
    assert.equal(bindings.rowCount, 1);
    assert.deepEqual(bindings.rows[0], {
      environment: 'staging',
      purpose: 'publish',
      chat_id: '-1001234567890',
      changed_by: account.id,
      // The public channel's handle is the peer the publisher will look for in
      // channels.getSendAs; without it every publish failed closed.
      mtproto_peer_id: '@staging_feed',
      send_as_verified_at: NOW,
    });

    const audit = await db.query(`
      select actor_admin_id::text as actor_admin_id, action, resource_type, resource_id, metadata
      from app_private.audit_events
    `);
    assert.equal(audit.rowCount, 2);
    const destinationAudit = audit.rows.find(({ action }) => action === 'destination.configure');
    const bootstrapAudit = audit.rows.find(({ action }) => action === 'admin.bootstrap');
    assert.ok(destinationAudit);
    assert.ok(bootstrapAudit);
    assert.deepEqual(destinationAudit.metadata, { chatId: '-1001234567890', chatType: 'channel' });
    assert.equal(bootstrapAudit.actor_admin_id, null);

    // Real PostgreSQL transaction: one decision creates exactly one durable intent;
    // a conflicting intent must roll back the submission transition and audit.
    const ids = ['123e4567-e89b-42d3-a456-426614174001', '123e4567-e89b-42d3-a456-426614174002', '123e4567-e89b-42d3-a456-426614174003'];
    for (const id of ids) {
      await db.query(`insert into app_private.submissions
        (id, source_user_id, source_chat_id, source_message_ids, staging_chat_id, staging_message_ids)
        values ($1::uuid, 10, 10, array[11]::bigint[], -100123, array[12]::bigint[])`, [id]);
    }
    const decisionArgs = { actor, repository, now: () => NOW, expectedVersion: 0 };
    assert.deepEqual(await decideSubmissionForPanel({ ...decisionArgs, submissionId: ids[0], decision: 'approve' }),
      { id: ids[0], state: 'approved', version: 1 });
    await assert.rejects(decideSubmissionForPanel({ ...decisionArgs, submissionId: ids[0], decision: 'approve' }),
      { code: 'SUBMISSION_STATE_CONFLICT' });
    await decideSubmissionForPanel({ ...decisionArgs, submissionId: ids[1], decision: 'reject' });
    const jobs = await db.query("select dedupe_key, payload from app_private.outbox_jobs where job_type = 'publish'");
    assert.equal(jobs.rowCount, 1);
    assert.deepEqual(jobs.rows[0].payload, { submissionId: ids[0] });
    await db.query("insert into app_private.outbox_jobs (dedupe_key, job_type, payload) values ($1, 'publish', '{}'::jsonb)", [`publish:${ids[2]}`]);
    await assert.rejects(decideSubmissionForPanel({ ...decisionArgs, submissionId: ids[2], decision: 'approve' }));
    const rolledBackSubmission = await db.query('select state, version from app_private.submissions where id = $1::uuid', [ids[2]]);
    assert.deepEqual(rolledBackSubmission.rows[0], { state: 'pending_review', version: 0 });
    const decisionAudit = await db.query("select action from app_private.audit_events where resource_type = 'submission'");
    assert.deepEqual(decisionAudit.rows.map(row => row.action).sort(), ['submission.approve', 'submission.reject']);

    const storedUpdate = await db.query(`
      select update_type, payload_sha256, processed_at
      from app_private.telegram_updates where update_id = 900001
    `);
    assert.equal(storedUpdate.rowCount, 1);
    assert.equal(storedUpdate.rows[0].update_type, 'channel_post');
    assert.equal(storedUpdate.rows[0].payload_sha256.length, 32);
    assert.ok(storedUpdate.rows[0].processed_at);

    await assert.rejects(repository.transaction(async (transaction) => {
      await transaction.upsertDestination({
        environment: 'staging',
        purpose: 'moderation',
        chatId: '-1001234567890',
        changedBy: account.id,
        verifiedAt: NOW.toISOString(),
      });
      await transaction.appendAudit({
        actorAdminId: account.id,
        action: 'unsafe.test',
        resourceType: 'test',
        metadata: { nested: { botToken: 'must-not-persist' } },
      });
    }), { code: 'INVALID_AUDIT_METADATA' });

    const rollback = await db.query(`
      select count(*)::integer as count from app_private.destination_bindings where purpose = 'moderation'
    `);
    assert.equal(rollback.rows[0].count, 0);
    const rawPayloadColumn = await db.query(`
      select column_name from information_schema.columns
      where table_schema = 'app_private' and table_name = 'telegram_updates'
    `);
    assert.equal(rawPayloadColumn.rows.some(({ column_name }) => column_name === 'payload'), false);
  } finally {
    await repository.close();
  }
});
