import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import {
  DRAIN_CRON_MIGRATION_VERSION,
  runCoreMigration,
  runDrainCronMigration,
  runFlowMigration,
  runRuntimeRoleMigration,
} from '../db/migrate.mjs';

const CORE_MIGRATION_URL = new URL('../db/migrations/202612010001_core.sql', import.meta.url);
const RUNTIME_ROLE_MIGRATION_URL = new URL('../db/migrations/202612010002_runtime_role.sql', import.meta.url);
const FLOW_MIGRATION_URL = new URL('../db/migrations/202612010003_flow.sql', import.meta.url);
const DRAIN_CRON_MIGRATION_URL = new URL('../db/migrations/202612020001_drain_cron.sql', import.meta.url);
const RUNTIME_PASSWORD = 'R'.repeat(48);
const ENDPOINT = 'https://panel.example/api/cron/drain';
const FIRST_SECRET = 'first_cron_secret_0123456789abcdef';
const SECOND_SECRET = 'second_cron_secret_fedcba9876543210';

/**
 * Isolated PostgreSQL WASM database with stand-ins for the three extensions the project
 * relies on: Supabase Vault, pg_cron (cron.job + cron.schedule) and pg_net (request queue +
 * net.http_post). The stand-ins keep the real signatures, so the generated job command and
 * the queued request are validated exactly as the extensions would receive them.
 */
async function createDatabase() {
  const db = new PGlite();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;

    create schema vault;
    create table vault.secrets (
      id uuid primary key default gen_random_uuid(),
      name text not null unique,
      secret text not null,
      description text not null default '',
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    );
    create view vault.decrypted_secrets as
      select id, name, secret as decrypted_secret, created_at, updated_at from vault.secrets;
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

    create schema cron;
    create table cron.job (
      jobid bigint generated always as identity primary key,
      schedule text not null,
      command text not null,
      nodename text not null default 'localhost',
      nodeport integer not null default 0,
      database text not null default 'postgres',
      username text not null default 'postgres',
      active boolean not null default true,
      jobname text
    );
    create unique index cron_job_name_username_idx on cron.job (jobname, username);
    create function cron.schedule(p_jobname text, p_schedule text, p_command text)
    returns bigint language plpgsql as $function$
    declare scheduled_id bigint;
    begin
      insert into cron.job (jobname, schedule, command)
      values (p_jobname, p_schedule, p_command)
      on conflict (jobname, username) do update
        set schedule = excluded.schedule, command = excluded.command
      returning jobid into scheduled_id;
      return scheduled_id;
    end
    $function$;

    create schema net;
    create table net.http_request_queue (
      id bigint generated always as identity primary key,
      method text not null,
      url text not null,
      headers jsonb not null,
      body jsonb,
      timeout_milliseconds integer not null
    );
    create function net.http_post(
      url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb,
      headers jsonb default '{"Content-Type": "application/json"}'::jsonb,
      timeout_milliseconds integer default 1000
    ) returns bigint language plpgsql as $function$
    declare request_id bigint;
    begin
      insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
      values ('POST', url, headers, body, timeout_milliseconds)
      returning id into request_id;
      return request_id;
    end
    $function$;
  `);
  return db;
}

function createMigrationClient(db) {
  return {
    query(sql, parameters = []) {
      const isMigration = sql.includes('create schema if not exists app_private;')
        || sql.includes('create role telegram_panel_runtime login')
        || sql.includes("values ('202612010003_flow'")
        || sql.includes("values ('202612020001_drain_cron'");
      return isMigration && parameters.length === 0 ? db.exec(sql) : db.query(sql, parameters);
    },
  };
}

/** pg_extension is a catalog table, so an isolated test database can record the two extensions. */
async function markExtensionInstalled(db, name, version) {
  await db.exec(`
    insert into pg_extension (oid, extname, extowner, extnamespace, extrelocatable, extversion)
    values (
      (select max(oid::bigint) + 1 from pg_extension)::oid,
      '${name}',
      (select oid from pg_roles where rolname = current_user),
      'pg_catalog'::regnamespace,
      false,
      '${version}'
    )
  `);
}

async function loadTemplates() {
  const [core, runtimeRole, flow, drainCron] = await Promise.all([
    readFile(CORE_MIGRATION_URL, 'utf8'),
    readFile(RUNTIME_ROLE_MIGRATION_URL, 'utf8'),
    readFile(FLOW_MIGRATION_URL, 'utf8'),
    readFile(DRAIN_CRON_MIGRATION_URL, 'utf8'),
  ]);
  return { core, runtimeRole, flow, drainCron };
}

test('drain cron migration needs the earlier migrations and both extensions', async () => {
  const db = await createDatabase();
  try {
    const migrationClient = createMigrationClient(db);
    const templates = await loadTemplates();

    assert.equal(await runCoreMigration(migrationClient, templates.core), 'applied');
    await assert.rejects(runDrainCronMigration(migrationClient, templates.drainCron), {
      code: 'MIGRATION_SEQUENCE_UNSUPPORTED',
    });
    assert.equal(
      await runRuntimeRoleMigration(migrationClient, templates.runtimeRole, RUNTIME_PASSWORD),
      'applied',
    );
    assert.equal(await runFlowMigration(migrationClient, templates.flow), 'applied');

    await assert.rejects(runDrainCronMigration(migrationClient, templates.drainCron), {
      code: 'MIGRATION_EXTENSION_REQUIRED',
    });
    await markExtensionInstalled(db, 'pg_cron', '1.6.4');
    await assert.rejects(runDrainCronMigration(migrationClient, templates.drainCron), {
      code: 'MIGRATION_EXTENSION_REQUIRED',
    });
    const ledger = await db.query(`
      select count(*)::integer as count from app_private.schema_migrations where version = $1
    `, [DRAIN_CRON_MIGRATION_VERSION]);
    assert.equal(ledger.rows[0].count, 0, 'a refused migration must not leave a ledger row');
    const created = await db.query(`
      select count(*)::integer as count
      from pg_catalog.pg_proc as procedure
      join pg_catalog.pg_namespace as namespace on namespace.oid = procedure.pronamespace
      where namespace.nspname = 'app_private' and procedure.proname = 'schedule_drain_cron'
    `);
    assert.equal(created.rows[0].count, 0, 'a refused migration must not create objects');

    await markExtensionInstalled(db, 'pg_net', '0.20.4');
    assert.equal(await runDrainCronMigration(migrationClient, templates.drainCron), 'applied');
    assert.equal(await runDrainCronMigration(migrationClient, templates.drainCron), 'already_applied');
    await assert.rejects(runDrainCronMigration(migrationClient, `${templates.drainCron}\n-- changed\n`), {
      code: 'MIGRATION_CHECKSUM_MISMATCH',
    });
    // The earlier migrations must still accept the ledger that now has four rows.
    assert.equal(await runFlowMigration(migrationClient, templates.flow), 'already_applied');
    assert.equal(await runCoreMigration(migrationClient, templates.core), 'already_applied');
  } finally {
    await db.close();
  }
});

test('drain cron job runs every minute and sends the Vault token without exposing it', async () => {
  const db = await createDatabase();
  try {
    const migrationClient = createMigrationClient(db);
    const templates = await loadTemplates();
    await markExtensionInstalled(db, 'pg_cron', '1.6.4');
    await markExtensionInstalled(db, 'pg_net', '0.20.4');
    await runCoreMigration(migrationClient, templates.core);
    await runRuntimeRoleMigration(migrationClient, templates.runtimeRole, RUNTIME_PASSWORD);
    await runFlowMigration(migrationClient, templates.flow);
    assert.equal(await runDrainCronMigration(migrationClient, templates.drainCron), 'applied');

    await assert.rejects(db.query('select app_private.schedule_drain_cron($1)', [ENDPOINT]), {
      message: 'drain cron secret is not stored',
    });
    await assert.rejects(db.query('select app_private.set_drain_cron_secret($1)', ['too-short']), {
      message: 'invalid drain cron secret input',
    });
    await assert.rejects(
      db.query('select app_private.set_drain_cron_secret($1)', ['0123456789abcdef\ninjected']),
      { message: 'invalid drain cron secret input' },
    );
    assert.equal((await db.query('select count(*)::integer as count from vault.secrets')).rows[0].count, 0);

    const stored = await db.query('select app_private.set_drain_cron_secret($1) as id', [FIRST_SECRET]);
    assert.match(stored.rows[0].id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u);
    const secrets = await db.query('select name from vault.secrets');
    assert.deepEqual(secrets.rows, [{ name: 'telegram_drain_cron_secret' }]);

    for (const invalid of [null, 'http://panel.example/api/cron/drain', `${ENDPOINT}/extra`, 'https://panel.example/other']) {
      await assert.rejects(db.query('select app_private.schedule_drain_cron($1)', [invalid]), {
        message: 'invalid drain endpoint url',
      });
    }
    const scheduled = await db.query('select app_private.schedule_drain_cron($1) as job_id', [ENDPOINT]);
    const jobId = scheduled.rows[0].job_id;
    assert.equal(jobId, 1);
    const job = (await db.query(`
      select jobname, schedule, command from cron.job where jobid = $1
    `, [jobId])).rows[0];
    assert.equal(job.jobname, 'telegram-outbox-drain');
    assert.equal(job.schedule, '* * * * *');
    assert.ok(job.command.includes(ENDPOINT), 'the job must target the drain endpoint');
    assert.ok(job.command.includes('app_private.get_drain_cron_secret()'), 'the job must read the token from Vault');
    assert.ok(!job.command.includes(FIRST_SECRET), 'the token must never be written into cron.job');

    // Run the stored command exactly as pg_cron would, then inspect what pg_net would send.
    const runJob = async () => {
      const result = await db.query(job.command);
      const requestId = result.rows[0].http_post;
      const queued = await db.query(`
        select method, url, headers, body, timeout_milliseconds
        from net.http_request_queue where id = $1
      `, [requestId]);
      return queued.rows[0];
    };
    assert.deepEqual(await runJob(), {
      method: 'POST',
      url: ENDPOINT,
      headers: { Authorization: `Bearer ${FIRST_SECRET}`, 'Content-Type': 'application/json' },
      body: {},
      timeout_milliseconds: 55_000,
    });

    // Rescheduling replaces the single job; rotating the token needs no reschedule.
    const rescheduled = await db.query('select app_private.schedule_drain_cron($1) as job_id', [ENDPOINT]);
    assert.equal(rescheduled.rows[0].job_id, jobId);
    assert.equal((await db.query('select count(*)::integer as count from cron.job')).rows[0].count, 1);
    await db.query('select app_private.set_drain_cron_secret($1)', [SECOND_SECRET]);
    assert.equal((await db.query('select count(*)::integer as count from vault.secrets')).rows[0].count, 1);
    const rotated = await runJob();
    assert.equal(rotated.headers.Authorization, `Bearer ${SECOND_SECRET}`);

    for (const role of ['anon', 'authenticated', 'service_role', 'telegram_panel_runtime']) {
      await db.exec(`set role ${role}`);
      await assert.rejects(db.query('select app_private.get_drain_cron_secret()'));
      await assert.rejects(db.query('select app_private.set_drain_cron_secret($1)', [FIRST_SECRET]));
      await assert.rejects(db.query('select app_private.schedule_drain_cron($1)', [ENDPOINT]));
      await db.exec('reset role');
    }
  } finally {
    await db.close();
  }
});
