import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApplicationError } from '../src/domain/errors.mjs';
import { createPostgresPoolFromEnvironment } from '../src/repositories/postgres-repository.mjs';

export const CORE_MIGRATION_VERSION = '202612010001_core';
export const RUNTIME_ROLE_MIGRATION_VERSION = '202612010002_runtime_role';
export const FLOW_MIGRATION_VERSION = '202612010003_flow';
export const DRAIN_CRON_MIGRATION_VERSION = '202612020001_drain_cron';
export const OWNER_FORWARD_MIGRATION_VERSION = '202612070001_owner_forward';
const SUPPORTED_MIGRATION_VERSIONS = new Set([
  CORE_MIGRATION_VERSION,
  RUNTIME_ROLE_MIGRATION_VERSION,
  FLOW_MIGRATION_VERSION,
  DRAIN_CRON_MIGRATION_VERSION,
  OWNER_FORWARD_MIGRATION_VERSION,
]);
const ADVISORY_LOCK_ID = '72819430001234';
const CHECKSUM_PLACEHOLDER = '__MIGRATION_SHA256__';
const MIGRATION_PATH = new URL('./migrations/202612010001_core.sql', import.meta.url);
const RUNTIME_ROLE_MIGRATION_PATH = new URL('./migrations/202612010002_runtime_role.sql', import.meta.url);
const FLOW_MIGRATION_PATH = new URL('./migrations/202612010003_flow.sql', import.meta.url);
const DRAIN_CRON_MIGRATION_PATH = new URL('./migrations/202612020001_drain_cron.sql', import.meta.url);
const OWNER_FORWARD_MIGRATION_PATH = new URL('./migrations/202612070001_owner_forward.sql', import.meta.url);

function migrationError(code = 'MIGRATION_DATABASE_ERROR') {
  return new ApplicationError(code, 503);
}

async function safeQuery(client, sql, parameters = []) {
  try {
    return await client.query(sql, parameters);
  } catch {
    throw migrationError();
  }
}

/** Render the checksum into the single SQL placeholder; the recorded digest covers the template. */
export function renderCoreMigration(template) {
  if (typeof template !== 'string'
      || template.split(CHECKSUM_PLACEHOLDER).length !== 2) {
    throw new ApplicationError('MIGRATION_TEMPLATE_INVALID', 500);
  }
  const checksum = createHash('sha256').update(template, 'utf8').digest('hex');
  return Object.freeze({
    sql: template.replace(CHECKSUM_PLACEHOLDER, checksum),
    checksum: Buffer.from(checksum, 'hex'),
  });
}

/**
 * Apply the one-time core migration under a transaction-scoped advisory lock. Transaction
 * scope is compatible with Supabase's transaction pooler; the checksum is committed atomically.
 */
export async function runCoreMigration(client, template) {
  if (!client || typeof client.query !== 'function') throw new TypeError('A PostgreSQL client is required');
  const rendered = renderCoreMigration(template);
  let transactionOpen = false;
  let outcome;
  let failure;

  try {
    await safeQuery(client, 'begin');
    transactionOpen = true;
    await safeQuery(client, 'select pg_advisory_xact_lock($1::bigint)', [ADVISORY_LOCK_ID]);

    const ledger = await safeQuery(client, `
      select to_regclass('app_private.schema_migrations')::text as table_name
    `);
    const ledgerExists = Boolean(ledger.rows[0]?.table_name);
    const untracked = await safeQuery(client, `
      select count(*)::integer as count
      from information_schema.tables
      where table_schema = 'app_private'
        and table_name <> 'schema_migrations'
        and table_type = 'BASE TABLE'
    `);
    const untrackedCount = Number(untracked.rows[0]?.count ?? 0);

    if (!ledgerExists && untrackedCount > 0) {
      throw new ApplicationError('MIGRATION_STATE_UNTRACKED', 409);
    }

    if (ledgerExists) {
      const rows = await safeQuery(client, `
        select version, checksum from app_private.schema_migrations
      `);
      if (rows.rows.length === 0 && untrackedCount > 0) {
        throw new ApplicationError('MIGRATION_STATE_UNTRACKED', 409);
      }
      if (rows.rows.some((row) => !SUPPORTED_MIGRATION_VERSIONS.has(row.version))) {
        throw new ApplicationError('MIGRATION_SEQUENCE_UNSUPPORTED', 409);
      }
      const applied = rows.rows.find((row) => row.version === CORE_MIGRATION_VERSION);
      if (rows.rows.some((row) => row.version === RUNTIME_ROLE_MIGRATION_VERSION) && !applied) {
        throw new ApplicationError('MIGRATION_SEQUENCE_UNSUPPORTED', 409);
      }
      if (applied) {
        const checksum = Buffer.from(applied.checksum);
        if (!checksum.equals(rendered.checksum)) {
          throw new ApplicationError('MIGRATION_CHECKSUM_MISMATCH', 409);
        }
        outcome = 'already_applied';
      }
    }

    if (!outcome) {
      try {
        // No parameters are used. PostgreSQL executes the statements inside this open transaction.
        await client.query(rendered.sql);
      } catch {
        throw migrationError('MIGRATION_FAILED');
      }

      const verified = await safeQuery(client, `
        select checksum from app_private.schema_migrations where version = $1
      `, [CORE_MIGRATION_VERSION]);
      if (verified.rows.length !== 1
          || !Buffer.from(verified.rows[0].checksum).equals(rendered.checksum)) {
        throw new ApplicationError('MIGRATION_CHECKSUM_MISMATCH', 409);
      }
      outcome = 'applied';
    }

    await safeQuery(client, 'commit');
    transactionOpen = false;
  } catch (error) {
    failure = error instanceof ApplicationError ? error : migrationError();
    if (transactionOpen) {
      try {
        await client.query('rollback');
        transactionOpen = false;
      } catch {
        failure = migrationError('MIGRATION_ROLLBACK_FAILED');
      }
    }
  }

  if (failure) throw failure;
  return outcome;
}

/** Apply the least-privilege server database role and its narrow Vault accessors. */
export async function runRuntimeRoleMigration(client, template, runtimePassword) {
  if (!client || typeof client.query !== 'function') throw new TypeError('A PostgreSQL client is required');
  const rendered = renderCoreMigration(template);
  let transactionOpen = false;
  let outcome;
  let failure;

  try {
    await safeQuery(client, 'begin');
    transactionOpen = true;
    await safeQuery(client, 'select pg_advisory_xact_lock($1::bigint)', [ADVISORY_LOCK_ID]);

    const ledger = await safeQuery(client, `
      select version, checksum from app_private.schema_migrations
    `);
    const rows = ledger.rows ?? [];
    if (rows.some((row) => !SUPPORTED_MIGRATION_VERSIONS.has(row.version))) {
      throw new ApplicationError('MIGRATION_SEQUENCE_UNSUPPORTED', 409);
    }
    if (!rows.some((row) => row.version === CORE_MIGRATION_VERSION)) {
      throw new ApplicationError('MIGRATION_SEQUENCE_UNSUPPORTED', 409);
    }

    const applied = rows.find((row) => row.version === RUNTIME_ROLE_MIGRATION_VERSION);
    if (applied) {
      if (!Buffer.from(applied.checksum).equals(rendered.checksum)) {
        throw new ApplicationError('MIGRATION_CHECKSUM_MISMATCH', 409);
      }
      const role = await safeQuery(client, `
        select rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
        from pg_catalog.pg_roles where rolname = 'telegram_panel_runtime'
      `);
      if (role.rows.length !== 1 || role.rows[0].rolcanlogin !== true
          || role.rows[0].rolsuper !== false || role.rows[0].rolcreatedb !== false
          || role.rows[0].rolcreaterole !== false || role.rows[0].rolbypassrls !== false) {
        throw new ApplicationError('RUNTIME_DATABASE_ROLE_INVALID', 503);
      }
      outcome = 'already_applied';
    } else {
      if (typeof runtimePassword !== 'string' || runtimePassword.length < 32 || runtimePassword.length > 256
          || /[\u0000-\u001f\u007f]/u.test(runtimePassword)) {
        throw new ApplicationError('RUNTIME_DATABASE_PASSWORD_INVALID', 400);
      }
      const role = await safeQuery(client, `
        select 1 from pg_catalog.pg_roles where rolname = 'telegram_panel_runtime'
      `);
      if (role.rows.length !== 0) throw new ApplicationError('MIGRATION_STATE_UNTRACKED', 409);

      await safeQuery(client, `
        select set_config('app.telegram_panel_runtime_password', $1, true)
      `, [runtimePassword]);
      try {
        await client.query(rendered.sql);
      } catch {
        throw migrationError('MIGRATION_FAILED');
      }

      const verified = await safeQuery(client, `
        select checksum from app_private.schema_migrations where version = $1
      `, [RUNTIME_ROLE_MIGRATION_VERSION]);
      if (verified.rows.length !== 1
          || !Buffer.from(verified.rows[0].checksum).equals(rendered.checksum)) {
        throw new ApplicationError('MIGRATION_CHECKSUM_MISMATCH', 409);
      }
      outcome = 'applied';
    }

    await safeQuery(client, 'commit');
    transactionOpen = false;
  } catch (error) {
    failure = error instanceof ApplicationError ? error : migrationError();
    if (transactionOpen) {
      try {
        await client.query('rollback');
        transactionOpen = false;
      } catch {
        failure = migrationError('MIGRATION_ROLLBACK_FAILED');
      }
    }
  }

  if (failure) throw failure;
  return outcome;
}

/**
 * Apply one incremental migration after the earlier ones. The DDL and its ledger row commit
 * together under the shared advisory lock. `requiredExtensions` is checked only when the
 * migration still has to be applied, so an already-applied migration stays verifiable even
 * if an extension is later removed.
 */
async function runIncrementalMigration(client, template, {
  version,
  requiredVersions,
  requiredExtensions = [],
}) {
  if (!client || typeof client.query !== 'function') throw new TypeError('A PostgreSQL client is required');
  const rendered = renderCoreMigration(template);
  let transactionOpen = false;
  let outcome;
  let failure;

  try {
    await safeQuery(client, 'begin');
    transactionOpen = true;
    await safeQuery(client, 'select pg_advisory_xact_lock($1::bigint)', [ADVISORY_LOCK_ID]);

    const ledger = await safeQuery(client, `
      select version, checksum from app_private.schema_migrations
    `);
    const rows = ledger.rows ?? [];
    if (rows.some((row) => !SUPPORTED_MIGRATION_VERSIONS.has(row.version))) {
      throw new ApplicationError('MIGRATION_SEQUENCE_UNSUPPORTED', 409);
    }
    if (requiredVersions.some((required) => !rows.some((row) => row.version === required))) {
      throw new ApplicationError('MIGRATION_SEQUENCE_UNSUPPORTED', 409);
    }

    const applied = rows.find((row) => row.version === version);
    if (applied) {
      if (!Buffer.from(applied.checksum).equals(rendered.checksum)) {
        throw new ApplicationError('MIGRATION_CHECKSUM_MISMATCH', 409);
      }
      outcome = 'already_applied';
    } else {
      if (requiredExtensions.length > 0) {
        const extensions = await safeQuery(client, `
          select extname from pg_catalog.pg_extension where extname = any($1::text[])
        `, [requiredExtensions]);
        const installed = new Set((extensions.rows ?? []).map((row) => row.extname));
        if (requiredExtensions.some((extension) => !installed.has(extension))) {
          throw new ApplicationError('MIGRATION_EXTENSION_REQUIRED', 409);
        }
      }
      try {
        // No parameters are used. PostgreSQL executes the statements inside this open transaction.
        await client.query(rendered.sql);
      } catch {
        throw migrationError('MIGRATION_FAILED');
      }
      const verified = await safeQuery(client, `
        select checksum from app_private.schema_migrations where version = $1
      `, [version]);
      if (verified.rows.length !== 1
          || !Buffer.from(verified.rows[0].checksum).equals(rendered.checksum)) {
        throw new ApplicationError('MIGRATION_CHECKSUM_MISMATCH', 409);
      }
      outcome = 'applied';
    }

    await safeQuery(client, 'commit');
    transactionOpen = false;
  } catch (error) {
    failure = error instanceof ApplicationError ? error : migrationError();
    if (transactionOpen) {
      try {
        await client.query('rollback');
        transactionOpen = false;
      } catch {
        failure = migrationError('MIGRATION_ROLLBACK_FAILED');
      }
    }
  }

  if (failure) throw failure;
  return outcome;
}

/**
 * Apply the incremental flow migration. It requires both earlier migrations because it
 * grants on the runtime role and extends core tables.
 */
export async function runFlowMigration(client, template) {
  return runIncrementalMigration(client, template, {
    version: FLOW_MIGRATION_VERSION,
    requiredVersions: [CORE_MIGRATION_VERSION, RUNTIME_ROLE_MIGRATION_VERSION],
  });
}

/**
 * Apply the pg_cron/pg_net drain scheduler. It only creates the Vault accessors and the
 * scheduling function; the token and the job itself are added by the operator afterwards.
 * Both extensions must already be enabled in the Supabase dashboard.
 */
export async function runDrainCronMigration(client, template) {
  return runIncrementalMigration(client, template, {
    version: DRAIN_CRON_MIGRATION_VERSION,
    requiredVersions: [
      CORE_MIGRATION_VERSION,
      RUNTIME_ROLE_MIGRATION_VERSION,
      FLOW_MIGRATION_VERSION,
    ],
    requiredExtensions: ['pg_cron', 'pg_net'],
  });
}

/**
 * Apply the Owner-account forward destination table. It needs only the core schema and
 * the runtime role, so it does not wait for the pg_cron/pg_net scheduler migration.
 */
export async function runOwnerForwardMigration(client, template) {
  return runIncrementalMigration(client, template, {
    version: OWNER_FORWARD_MIGRATION_VERSION,
    requiredVersions: [CORE_MIGRATION_VERSION, RUNTIME_ROLE_MIGRATION_VERSION],
  });
}

async function main(arguments_) {
  if (arguments_.includes('--help')) {
    console.log('Dry run: npm run db:migrate. Apply only with --apply, MIGRATION_APPROVAL=telegram-bot-poc, MIGRATION_DATABASE_URL, and (on first role setup) PANEL_DATABASE_RUNTIME_PASSWORD. The drain cron migration also needs the pg_cron and pg_net extensions enabled in Supabase.');
    return;
  }
  if (!arguments_.includes('--apply')) {
    console.log('Dry run only: no database connection or changes made.');
    console.log('Apply only after review, with MIGRATION_APPROVAL=telegram-bot-poc, MIGRATION_DATABASE_URL, and --apply. PANEL_DATABASE_RUNTIME_PASSWORD is required only for first role setup. The drain cron migration also needs the pg_cron and pg_net extensions enabled in Supabase.');
    return;
  }
  if (arguments_.length !== 1 || process.env.MIGRATION_APPROVAL !== 'telegram-bot-poc') {
    throw new ApplicationError('MIGRATION_APPROVAL_REQUIRED', 403);
  }
  const migrationDatabaseUrl = process.env.MIGRATION_DATABASE_URL;
  if (typeof migrationDatabaseUrl !== 'string' || migrationDatabaseUrl.length < 1) {
    throw new ApplicationError('MIGRATION_DATABASE_URL_REQUIRED', 403);
  }
  const runtimePassword = process.env.PANEL_DATABASE_RUNTIME_PASSWORD;

  const template = await readFile(MIGRATION_PATH, 'utf8');
  const runtimeRoleTemplate = await readFile(RUNTIME_ROLE_MIGRATION_PATH, 'utf8');
  const flowTemplate = await readFile(FLOW_MIGRATION_PATH, 'utf8');
  const drainCronTemplate = await readFile(DRAIN_CRON_MIGRATION_PATH, 'utf8');
  const ownerForwardTemplate = await readFile(OWNER_FORWARD_MIGRATION_PATH, 'utf8');
  const pool = await createPostgresPoolFromEnvironment({
    ...process.env,
    DATABASE_URL: migrationDatabaseUrl,
  });
  let client;
  try {
    client = await pool.connect();
    const coreOutcome = await runCoreMigration(client, template);
    const runtimeRoleOutcome = await runRuntimeRoleMigration(client, runtimeRoleTemplate, runtimePassword);
    const flowOutcome = await runFlowMigration(client, flowTemplate);
    // Before the scheduler migration: it needs extensions that may still be missing.
    const ownerForwardOutcome = await runOwnerForwardMigration(client, ownerForwardTemplate);
    const drainCronOutcome = await runDrainCronMigration(client, drainCronTemplate);
    console.log(coreOutcome === 'applied'
      ? 'Core migration applied.'
      : 'Core migration already applied with matching checksum.');
    console.log(runtimeRoleOutcome === 'applied'
      ? 'Least-privilege runtime role migration applied.'
      : 'Least-privilege runtime role migration already applied with matching checksum.');
    console.log(flowOutcome === 'applied'
      ? 'Flow migration applied.'
      : 'Flow migration already applied with matching checksum.');
    console.log(ownerForwardOutcome === 'applied'
      ? 'Owner forward destination migration applied.'
      : 'Owner forward destination migration already applied with matching checksum.');
    console.log(drainCronOutcome === 'applied'
      ? 'Drain cron migration applied. Store the CRON_SECRET and schedule the job next.'
      : 'Drain cron migration already applied with matching checksum.');
  } finally {
    client?.release();
    await pool.end().catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    const code = error instanceof ApplicationError ? error.code : 'MIGRATION_FAILED';
    console.error(`Database migration not completed (${code}).`);
    if (code === 'MIGRATION_EXTENSION_REQUIRED') {
      console.error('Enable the pg_cron and pg_net extensions in the Supabase dashboard, then run it again.');
    }
    process.exitCode = 1;
  });
}
