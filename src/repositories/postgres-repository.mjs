import { readFile } from 'node:fs/promises';
import { ApplicationError } from '../domain/errors.mjs';
import {
  normalizePositiveTelegramId,
  normalizeTelegramChatId,
  normalizeTelegramId,
} from '../domain/telegram-updates.mjs';

const DATABASE_URL_MAX_LENGTH = 4_096;
const SUPABASE_ROOT_CA_PATH = new URL('../../db/supabase-prod-ca-2021.crt', import.meta.url);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CHAT_TYPES = new Set(['channel', 'group', 'supergroup']);
const MEMBER_STATUSES = new Set(['creator', 'administrator', 'member', 'restricted', 'left', 'kicked']);
const AUDIT_SENSITIVE_KEY_PATTERN = /(?:token|password|secret|session|credential|authorization|cookie|api.?key|login.?code|phone.?code.?hash)/i;
const MAX_AUDIT_BYTES = 8_192;
const AUTH_FAILURE_LIMIT = 8;
const BOOTSTRAP_LOCK_ID = '72819430001235';
const BOT_INTEGRATION_LOCK_ID = '72819430001236';

function storageUnavailable() {
  return new ApplicationError('STORAGE_UNAVAILABLE', 503);
}

function normalizeTimestamp(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  return date.toISOString();
}

function requireAdminId(value) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  }
  return value;
}

function requireUsername(value) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(value)) {
    throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  }
  return value;
}

function requireHash(value) {
  if (!Buffer.isBuffer(value) || value.length !== 32) {
    throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  }
  return value;
}

function requireAuthLevel(value) {
  if (!['password', 'enrollment', 'full'].includes(value)) {
    throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  }
  return value;
}

function mapAdminAccount(row) {
  if (!row) return null;
  return Object.freeze({
    id: String(row.id),
    username: row.username,
    passwordHash: row.password_hash,
    role: row.role,
    active: row.status === 'active',
    mustRotateCredentials: row.must_rotate_credentials === true,
    mustEnrollBackupPasskey: row.must_enroll_backup_passkey === true,
    failedLoginAttempts: Number(row.failed_login_attempts ?? 0),
    lockedUntil: row.locked_until ? new Date(row.locked_until).toISOString() : null,
  });
}

function mapWebAuthnCredential(row) {
  if (!row) return null;
  const signCount = Number(row.sign_count);
  if (!Number.isSafeInteger(signCount) || signCount < 0) {
    throw new ApplicationError('WEBAUTHN_CREDENTIAL_INVALID', 503);
  }
  return Object.freeze({
    credentialId: row.credential_id,
    adminId: String(row.admin_id),
    publicKey: Buffer.from(row.public_key),
    signCount,
    transports: Object.freeze([...(row.transports ?? [])]),
    credentialDeviceType: row.credential_device_type,
    credentialBackedUp: row.credential_backed_up === true,
    label: row.label,
  });
}

function mapAdminSession(row) {
  if (!row) return null;
  return Object.freeze({
    adminId: String(row.admin_id),
    username: row.username,
    role: row.role,
    active: row.admin_status === 'active',
    authLevel: row.auth_level,
    stepUpVerifiedAt: row.step_up_verified_at ? new Date(row.step_up_verified_at).toISOString() : null,
    mustRotateCredentials: row.must_rotate_credentials === true,
    mustEnrollBackupPasskey: row.must_enroll_backup_passkey === true,
    csrfTokenHash: Buffer.from(row.csrf_token_hash),
    expiresAt: new Date(row.expires_at).toISOString(),
  });
}

function requireChatType(value) {
  if (!CHAT_TYPES.has(value)) throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  return value;
}

function requireEvidenceTypes(value) {
  const allowed = new Set(['channel_post', 'my_chat_member', 'chat_member']);
  if (!Array.isArray(value) || value.length < 1 || value.length > allowed.size
      || value.some((item) => !allowed.has(item))) {
    throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  }
  return [...new Set(value)];
}

function mapKnownChat(row) {
  if (!row) return null;
  return Object.freeze({
    chatId: String(row.chat_id),
    chatType: row.chat_type,
    title: row.title ?? null,
    username: row.username ?? null,
    evidenceUpdateTypes: Object.freeze([...row.evidence_update_types]),
    botStatus: row.bot_status ?? null,
    canPostMessages: row.can_post_messages === true,
    lastSeenUpdateId: row.last_seen_update_id === null ? null : String(row.last_seen_update_id),
    lastSeenAt: row.last_seen_at instanceof Date ? row.last_seen_at.toISOString() : String(row.last_seen_at),
    active: row.active === true,
  });
}

function mapTelegramUser(row) {
  if (!row) return null;
  return Object.freeze({
    userId: String(row.user_id),
    publicNumber: row.public_number === null || row.public_number === undefined
      ? null : Number(row.public_number),
    flowState: row.flow_state,
    menuChatId: row.menu_chat_id ?? null,
    menuMessageId: row.menu_message_id ?? null,
    menuPage: row.menu_page,
    consentAt: row.consent_at ?? null,
    username: row.username ?? null,
    displayName: row.display_name ?? null,
    lastSeenAt: row.last_seen_at ?? null,
  });
}

function mapSubmissionRow(row) {
  if (!row) return null;
  return Object.freeze({
    id: row.id,
    publicCaseNumber: row.public_case_number === null || row.public_case_number === undefined
      ? null : Number(row.public_case_number),
    state: row.state,
    version: Number(row.version ?? 0),
  });
}

function mapSubmissionDetail(row) {
  if (!row) return null;
  return Object.freeze({
    id: row.id,
    publicCaseNumber: row.public_case_number === null || row.public_case_number === undefined
      ? null : Number(row.public_case_number),
    sourceUserId: row.source_user_id,
    sourceChatId: row.source_chat_id,
    sourceMessageIds: Object.freeze([...(row.source_message_ids ?? [])]),
    stagingChatId: row.staging_chat_id,
    stagingMessageIds: Object.freeze([...(row.staging_message_ids ?? [])]),
    stagingCardMessageId: row.staging_card_message_id ?? null,
    state: row.state,
    contentKind: row.content_kind ?? null,
    mediaGroupId: row.media_group_id ?? null,
    decisionBy: row.decision_by ?? null,
    decidedAt: row.decided_at ?? null,
    version: Number(row.version ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function requireIntakeKey(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 160) {
    throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  }
  return value;
}

function requireMessageIdList(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) {
    throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  }
  const normalized = value.map((id) => normalizePositiveTelegramId(id));
  if (new Set(normalized).size !== normalized.length) {
    throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  }
  return normalized;
}

function sanitizeLastError(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
  const sanitized = value.replace(/[\u0000-\u001F\u007F]/g, ' ').slice(0, 200);
  return sanitized.length > 0 ? sanitized : null;
}

function containsSensitiveAuditKey(value, depth = 0) {
  if (depth > 8) return true;
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => containsSensitiveAuditKey(item, depth + 1));
  return Object.entries(value).some(([key, item]) => AUDIT_SENSITIVE_KEY_PATTERN.test(key)
    || containsSensitiveAuditKey(item, depth + 1));
}

function serializeAuditMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)
      || containsSensitiveAuditKey(metadata)) {
    throw new ApplicationError('INVALID_AUDIT_METADATA', 400);
  }
  let serialized;
  try {
    serialized = JSON.stringify(metadata);
  } catch {
    throw new ApplicationError('INVALID_AUDIT_METADATA', 400);
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_AUDIT_BYTES) {
    throw new ApplicationError('INVALID_AUDIT_METADATA', 400);
  }
  return serialized;
}

/**
 * Validate a Postgres URL without ever placing it in an error or log. TLS certificate
 * and hostname verification are enforced by the pool configuration as well.
 */
function normalizePostgresConnectionString(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > DATABASE_URL_MAX_LENGTH) {
    throw new ApplicationError('DATABASE_CONFIGURATION_INVALID', 500);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ApplicationError('DATABASE_CONFIGURATION_INVALID', 500);
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname
      || !url.username || !url.password || url.hash) {
    throw new ApplicationError('DATABASE_CONFIGURATION_INVALID', 500);
  }
  const configuredTlsMode = url.searchParams.get('sslmode');
  if (configuredTlsMode && !['verify-full', 'verify-ca', 'require'].includes(configuredTlsMode)) {
    throw new ApplicationError('DATABASE_TLS_REQUIRED', 500);
  }
  // Never let pg-connection-string replace the pinned CA configuration passed below.
  // TLS query parameters in DATABASE_URL are validated above, then discarded in favor
  // of the bundled Supabase Root 2021 CA and strict certificate/hostname verification.
  for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslpassword', 'ssl', 'sslnegotiation', 'uselibpqcompat']) {
    url.searchParams.delete(key);
  }
  return url.toString();
}

/** Validate connection settings without returning the credential-bearing connection string. */
export function validatePostgresConnectionString(value) {
  normalizePostgresConnectionString(value);
  return true;
}

/** Create a bounded, TLS-verified pg.Pool. This is intentionally separate from module import. */
export async function createPostgresPoolFromEnvironment(env = process.env) {
  const connectionString = normalizePostgresConnectionString(env.DATABASE_URL);
  let ca;
  try {
    ca = await readFile(SUPABASE_ROOT_CA_PATH, 'utf8');
  } catch {
    throw new ApplicationError('DATABASE_TLS_CONFIGURATION_INVALID', 500);
  }
  let Pool;
  try {
    ({ Pool } = await import('pg'));
  } catch {
    throw new ApplicationError('DATABASE_DRIVER_UNAVAILABLE', 500);
  }
  const pool = new Pool({
    connectionString,
    ssl: { ca, rejectUnauthorized: true },
    // Serverless instances scale horizontally; keep a single pooled connection per warm instance.
    max: 1,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 10_000,
    query_timeout: 8_000,
    application_name: 'telegram-bot-panel',
    options: '-c statement_timeout=8000 -c lock_timeout=3000 -c idle_in_transaction_session_timeout=10000',
  });
  // Avoid an unhandled EventEmitter error while never leaking driver details to logs.
  pool.on('error', () => {});
  return pool;
}

class PostgresTransaction {
  #client;

  constructor(client) {
    this.#client = client;
  }

  async #query(text, parameters = []) {
    try {
      return await this.#client.query(text, parameters);
    } catch {
      throw storageUnavailable();
    }
  }

  async acquireBootstrapLock() {
    await this.#query('select pg_advisory_xact_lock($1::bigint)', [BOOTSTRAP_LOCK_ID]);
  }

  async countAdminAccounts() {
    const result = await this.#query('select count(*)::integer as count from app_private.admin_accounts');
    return Number(result.rows[0]?.count ?? 0);
  }

  async createAdminAccount({ username, passwordHash }) {
    const normalizedUsername = requireUsername(username);
    if (typeof passwordHash !== 'string' || passwordHash.length < 40 || passwordHash.length > 512) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const result = await this.#query(`
      insert into app_private.admin_accounts (username, password_hash, role, must_rotate_credentials, must_enroll_backup_passkey)
      values ($1, $2, 'superadmin', true, true)
      returning id::text, username, role
    `, [normalizedUsername, passwordHash]);
    if (result.rowCount !== 1) throw storageUnavailable();
    return Object.freeze({ id: result.rows[0].id, username: result.rows[0].username, role: result.rows[0].role });
  }

  async updateAdminCredentials({ adminId, username, passwordHash, updatedAt }) {
    const id = requireAdminId(adminId);
    const normalizedUsername = requireUsername(username);
    if (typeof passwordHash !== 'string' || passwordHash.length < 40 || passwordHash.length > 512) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const timestamp = normalizeTimestamp(updatedAt);
    const result = await this.#query(`
      update app_private.admin_accounts
      set username = $2, password_hash = $3, must_rotate_credentials = false, updated_at = $4::timestamptz
      where id = $1::uuid and status = 'active'
      returning id::text
    `, [id, normalizedUsername, passwordHash, timestamp]);
    if (result.rowCount !== 1) throw new ApplicationError('ADMIN_NOT_AVAILABLE', 409);
  }

  async recordAdminLoginFailure({ adminId, now = new Date() }) {
    const id = requireAdminId(adminId);
    const timestamp = normalizeTimestamp(now);
    await this.#query(`
      update app_private.admin_accounts
      set failed_login_attempts = failed_login_attempts + 1,
        locked_until = case
          when failed_login_attempts + 1 >= $2 then $3::timestamptz + interval '15 minutes'
          else locked_until end,
        updated_at = $3::timestamptz
      where id = $1::uuid and status = 'active'
    `, [id, AUTH_FAILURE_LIMIT, timestamp]);
  }

  async clearAdminLoginFailures(adminId, now = new Date()) {
    const id = requireAdminId(adminId);
    const timestamp = normalizeTimestamp(now);
    await this.#query(`
      update app_private.admin_accounts
      set failed_login_attempts = 0, locked_until = null, updated_at = $2::timestamptz
      where id = $1::uuid and status = 'active'
    `, [id, timestamp]);
  }

  async setAdminBackupPasskeyRequirement(adminId, required) {
    const id = requireAdminId(adminId);
    if (typeof required !== 'boolean') throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    const result = await this.#query(`
      update app_private.admin_accounts
      set must_enroll_backup_passkey = $2, updated_at = now()
      where id = $1::uuid and status = 'active'
      returning id
    `, [id, required]);
    if (result.rowCount !== 1) throw new ApplicationError('ADMIN_NOT_AVAILABLE', 409);
  }

  async acquireBotIntegrationLock() {
    await this.#query('select pg_advisory_xact_lock($1::bigint)', [BOT_INTEGRATION_LOCK_ID]);
  }

  async getBotIntegration() {
    const result = await this.#query(`
      select status, bot_user_id::text, bot_username, vault_secret_id::text, updated_at
      from app_private.bot_integrations where singleton_id = 1 for update
    `);
    const row = result.rows[0];
    return row ? Object.freeze({
      status: row.status,
      botUserId: row.bot_user_id === null ? null : String(row.bot_user_id),
      botUsername: row.bot_username ?? null,
      vaultSecretId: row.vault_secret_id ?? null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    }) : null;
  }

  async insertAdminSession({ sessionTokenHash, csrfTokenHash, adminId, authLevel, expiresAt, stepUpVerifiedAt = null }) {
    const sessionHash = requireHash(sessionTokenHash);
    const csrfHash = requireHash(csrfTokenHash);
    const id = requireAdminId(adminId);
    const level = requireAuthLevel(authLevel);
    const expiry = normalizeTimestamp(expiresAt);
    const stepUp = stepUpVerifiedAt === null ? null : normalizeTimestamp(stepUpVerifiedAt);
    const result = await this.#query(`
      insert into app_private.admin_sessions
        (session_token_hash, csrf_token_hash, admin_id, auth_level, expires_at, step_up_verified_at)
      values ($1, $2, $3::uuid, $4, $5::timestamptz, $6::timestamptz)
      returning admin_id
    `, [sessionHash, csrfHash, id, level, expiry, stepUp]);
    if (result.rowCount !== 1) throw storageUnavailable();
  }

  async updateAdminSession({ sessionTokenHash, authLevel, expiresAt, stepUpVerifiedAt = null, now = new Date() }) {
    const sessionHash = requireHash(sessionTokenHash);
    const level = requireAuthLevel(authLevel);
    const expiry = normalizeTimestamp(expiresAt);
    const stepUp = stepUpVerifiedAt === null ? null : normalizeTimestamp(stepUpVerifiedAt);
    const timestamp = normalizeTimestamp(now);
    const result = await this.#query(`
      update app_private.admin_sessions
      set auth_level = $2, expires_at = $3::timestamptz, step_up_verified_at = $4::timestamptz,
        last_seen_at = $5::timestamptz
      where session_token_hash = $1 and revoked_at is null and expires_at > $5::timestamptz
      returning admin_id
    `, [sessionHash, level, expiry, stepUp, timestamp]);
    if (result.rowCount !== 1) throw new ApplicationError('SESSION_INVALID', 401);
  }

  async revokeAdminSession(sessionTokenHash, revokedAt = new Date()) {
    const sessionHash = requireHash(sessionTokenHash);
    const timestamp = normalizeTimestamp(revokedAt);
    await this.#query(`
      update app_private.admin_sessions
      set revoked_at = $2::timestamptz
      where session_token_hash = $1 and revoked_at is null
    `, [sessionHash, timestamp]);
  }

  async countWebAuthnCredentials(adminId) {
    const id = requireAdminId(adminId);
    const result = await this.#query(`
      select count(*)::integer as count from app_private.webauthn_credentials where admin_id = $1::uuid
    `, [id]);
    return Number(result.rows[0]?.count ?? 0);
  }

  async insertWebAuthnChallenge({ challenge, adminId, sessionTokenHash, ceremony, expectedOrigin, rpId, expiresAt }) {
    const id = requireAdminId(adminId);
    const sessionHash = requireHash(sessionTokenHash);
    const expiry = normalizeTimestamp(expiresAt);
    if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(challenge)
        || !['registration', 'authentication'].includes(ceremony)
        || typeof expectedOrigin !== 'string' || expectedOrigin.length > 256
        || typeof rpId !== 'string' || rpId.length > 253) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    await this.#query(`
      delete from app_private.webauthn_challenges where expires_at <= now()
    `);
    await this.#query(`
      insert into app_private.webauthn_challenges
        (challenge, admin_id, session_token_hash, ceremony, expected_origin, rp_id, expires_at)
      values ($1, $2::uuid, $3, $4, $5, $6, $7::timestamptz)
    `, [challenge, id, sessionHash, ceremony, expectedOrigin, rpId, expiry]);
  }

  async insertWebAuthnCredential({ credentialId, adminId, publicKey, signCount, transports, label, credentialDeviceType, credentialBackedUp }) {
    const id = requireAdminId(adminId);
    if (typeof credentialId !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(credentialId)
        || !Buffer.isBuffer(publicKey) || publicKey.length < 32 || publicKey.length > 4096
        || !Number.isSafeInteger(signCount) || signCount < 0
        || !Array.isArray(transports) || transports.length > 8
        || transports.some((item) => typeof item !== 'string' || item.length > 32)
        || typeof label !== 'string' || Array.from(label).length < 1 || Array.from(label).length > 80
        || !['singleDevice', 'multiDevice'].includes(credentialDeviceType)
        || typeof credentialBackedUp !== 'boolean') {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    await this.#query(`
      insert into app_private.webauthn_credentials
        (credential_id, admin_id, public_key, sign_count, transports, label, credential_device_type, credential_backed_up)
      values ($1, $2::uuid, $3, $4::bigint, $5::text[], $6, $7, $8)
    `, [credentialId, id, publicKey, signCount, [...new Set(transports)], label, credentialDeviceType, credentialBackedUp]);
  }

  async consumeWebAuthnChallenge({ challenge, adminId, sessionTokenHash, ceremony, consumedAt = new Date() }) {
    const id = requireAdminId(adminId);
    const sessionHash = requireHash(sessionTokenHash);
    const timestamp = normalizeTimestamp(consumedAt);
    const result = await this.#query(`
      update app_private.webauthn_challenges
      set consumed_at = $5::timestamptz
      where challenge = $1 and admin_id = $2::uuid and session_token_hash = $3
        and ceremony = $4 and consumed_at is null and expires_at > $5::timestamptz
      returning challenge
    `, [challenge, id, sessionHash, ceremony, timestamp]);
    if (result.rowCount !== 1) throw new ApplicationError('WEBAUTHN_CHALLENGE_INVALID', 401);
  }

  async updateWebAuthnCredentialAfterAuthentication({ credentialId, adminId, previousSignCount, newSignCount, lastUsedAt, credentialDeviceType, credentialBackedUp }) {
    const id = requireAdminId(adminId);
    const timestamp = normalizeTimestamp(lastUsedAt);
    if (typeof credentialId !== 'string' || !Number.isSafeInteger(previousSignCount) || previousSignCount < 0
        || !Number.isSafeInteger(newSignCount) || newSignCount < previousSignCount
        || !['singleDevice', 'multiDevice'].includes(credentialDeviceType)
        || typeof credentialBackedUp !== 'boolean') {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const result = await this.#query(`
      update app_private.webauthn_credentials
      set sign_count = $4::bigint, last_used_at = $5::timestamptz,
        credential_device_type = $6, credential_backed_up = $7
      where credential_id = $1 and admin_id = $2::uuid and sign_count = $3::bigint
      returning credential_id
    `, [credentialId, id, previousSignCount, newSignCount, timestamp, credentialDeviceType, credentialBackedUp]);
    if (result.rowCount !== 1) throw new ApplicationError('WEBAUTHN_CREDENTIAL_STATE_CONFLICT', 409);
  }

  async setAuthRateLimit({ bucketHash, now = new Date() }) {
    const bucket = requireHash(bucketHash);
    const timestamp = normalizeTimestamp(now);
    await this.#query(`
      insert into app_private.auth_rate_limits (bucket_hash, window_started_at, attempt_count, updated_at)
      values ($1, $2::timestamptz, 1, $2::timestamptz)
      on conflict (bucket_hash) do update set
        window_started_at = case
          when app_private.auth_rate_limits.window_started_at <= $2::timestamptz - interval '15 minutes'
          then $2::timestamptz else app_private.auth_rate_limits.window_started_at end,
        attempt_count = case
          when app_private.auth_rate_limits.window_started_at <= $2::timestamptz - interval '15 minutes'
          then 1 else app_private.auth_rate_limits.attempt_count + 1 end,
        blocked_until = case
          when app_private.auth_rate_limits.window_started_at <= $2::timestamptz - interval '15 minutes'
            then null
          when app_private.auth_rate_limits.attempt_count + 1 >= $3
            then $2::timestamptz + interval '15 minutes'
          else app_private.auth_rate_limits.blocked_until end,
        updated_at = $2::timestamptz
    `, [bucket, timestamp, AUTH_FAILURE_LIMIT]);
    await this.#query(`
      delete from app_private.auth_rate_limits where updated_at < $1::timestamptz - interval '1 day'
    `, [timestamp]);
  }

  async clearAuthRateLimit(bucketHash) {
    const bucket = requireHash(bucketHash);
    await this.#query('delete from app_private.auth_rate_limits where bucket_hash = $1', [bucket]);
  }

  async decideSubmissionAndQueue({
    submissionId,
    actorAdminId = null,
    actorTelegramUserId = null,
    decision,
    expectedVersion,
    decidedAt,
  }) {
    const id = requireAdminId(submissionId);
    const adminId = actorAdminId === null || actorAdminId === undefined ? null : requireAdminId(actorAdminId);
    const telegramActor = actorTelegramUserId === null || actorTelegramUserId === undefined
      ? null
      : normalizePositiveTelegramId(actorTelegramUserId);
    if (!adminId && !telegramActor) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const timestamp = normalizeTimestamp(decidedAt);
    if (!['approve', 'reject'].includes(decision) || !Number.isSafeInteger(expectedVersion)
        || expectedVersion < 0 || expectedVersion >= 2147483647) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const state = decision === 'approve' ? 'approved' : 'rejected';
    const result = await this.#query(`
      update app_private.submissions
      set state = $2, decision_by = $3::uuid, decision_by_telegram_user_id = $6::bigint,
          decided_at = $4::timestamptz,
          updated_at = $4::timestamptz, version = version + 1
      where id = $1::uuid and state = 'pending_review' and version = $5::integer
      returning id::text, state, version
    `, [id, state, adminId, timestamp, expectedVersion, telegramActor]);
    if (result.rowCount !== 1) throw new ApplicationError('SUBMISSION_STATE_CONFLICT', 409);
    if (decision === 'approve') {
      // A duplicate key here is a conflict, not a success: roll back the decision.
      await this.#query(`
        insert into app_private.outbox_jobs (dedupe_key, job_type, payload, available_at)
        values ($1, 'publish', jsonb_build_object('submissionId', $2::text), $3::timestamptz)
      `, [`publish:${id}`, id, timestamp]);
    }
    await this.appendAudit({
      actorAdminId: adminId,
      action: `submission.${decision}`,
      resourceType: 'submission',
      resourceId: id,
      metadata: {
        decision,
        version: Number(result.rows[0].version),
        ...(telegramActor ? { actorTelegramUserId: telegramActor } : {}),
      },
    });
    return Object.freeze({ id, state, version: Number(result.rows[0].version) });
  }

  async insertUpdateOnce({ updateId, updateType, payloadSha256, receivedAt }) {
    const id = normalizeTelegramId(updateId, { allowNegative: false });
    const timestamp = normalizeTimestamp(receivedAt);
    if (typeof updateType !== 'string' || updateType.length < 1 || updateType.length > 64
        || !Buffer.isBuffer(payloadSha256) || payloadSha256.length !== 32) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const result = await this.#query(`
      insert into app_private.telegram_updates
        (update_id, update_type, payload_sha256, received_at)
      values ($1::bigint, $2, $3, $4::timestamptz)
      on conflict (update_id) do nothing
      returning update_id
    `, [id, updateType, payloadSha256, timestamp]);
    return result.rowCount === 1;
  }

  async upsertKnownChat(record) {
    const chatId = normalizeTelegramChatId(record?.chatId);
    const chatType = requireChatType(record?.chatType);
    const evidenceTypes = requireEvidenceTypes(record?.evidenceUpdateTypes);
    const updateId = normalizeTelegramId(record?.lastSeenUpdateId, { allowNegative: false });
    const lastSeenAt = normalizeTimestamp(record?.lastSeenAt);
    if (record.title !== null && record.title !== undefined
        && (typeof record.title !== 'string' || Array.from(record.title).length > 256)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (record.username !== null && record.username !== undefined
        && (typeof record.username !== 'string' || Array.from(record.username).length > 64)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (record.botStatus !== null && record.botStatus !== undefined && !MEMBER_STATUSES.has(record.botStatus)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (typeof record.active !== 'boolean' || typeof record.canPostMessages !== 'boolean') {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }

    const result = await this.#query(`
      insert into app_private.known_chats (
        chat_id, chat_type, title, username, evidence_update_types, bot_status,
        can_post_messages, last_seen_update_id, last_seen_at, active
      ) values (
        $1::bigint, $2, $3, $4, $5::text[], $6, $7, $8::bigint, $9::timestamptz, $10
      )
      on conflict (chat_id) do update set
        title = case
          when excluded.last_seen_update_id >= app_private.known_chats.last_seen_update_id
          then coalesce(excluded.title, app_private.known_chats.title)
          else app_private.known_chats.title end,
        username = case
          when excluded.last_seen_update_id >= app_private.known_chats.last_seen_update_id
          then coalesce(excluded.username, app_private.known_chats.username)
          else app_private.known_chats.username end,
        evidence_update_types = (
          select array_agg(distinct evidence order by evidence)
          from unnest(app_private.known_chats.evidence_update_types || excluded.evidence_update_types) as expanded(evidence)
        ),
        bot_status = case
          when excluded.bot_status is not null
            and excluded.last_seen_update_id >= app_private.known_chats.last_seen_update_id
          then excluded.bot_status else app_private.known_chats.bot_status end,
        can_post_messages = case
          when excluded.bot_status is not null
            and excluded.last_seen_update_id >= app_private.known_chats.last_seen_update_id
          then excluded.can_post_messages else app_private.known_chats.can_post_messages end,
        active = case
          when excluded.bot_status is not null
            and excluded.last_seen_update_id >= app_private.known_chats.last_seen_update_id
          then excluded.active else app_private.known_chats.active end,
        last_seen_update_id = greatest(app_private.known_chats.last_seen_update_id, excluded.last_seen_update_id),
        last_seen_at = case
          when excluded.last_seen_update_id >= app_private.known_chats.last_seen_update_id
          then excluded.last_seen_at else app_private.known_chats.last_seen_at end
      where app_private.known_chats.chat_type = excluded.chat_type
      returning chat_id
    `, [
      chatId,
      chatType,
      record.title ?? null,
      record.username ?? null,
      evidenceTypes,
      record.botStatus ?? null,
      record.canPostMessages,
      updateId,
      lastSeenAt,
      record.active,
    ]);
    if (result.rowCount !== 1) throw new ApplicationError('CHAT_RECORD_CONFLICT', 409);
  }

  async markUpdateProcessed(updateId, processedAt) {
    const id = normalizeTelegramId(updateId, { allowNegative: false });
    const timestamp = normalizeTimestamp(processedAt);
    const result = await this.#query(`
      update app_private.telegram_updates
      set processed_at = $2::timestamptz
      where update_id = $1::bigint and processed_at is null
      returning update_id
    `, [id, timestamp]);
    if (result.rowCount !== 1) throw new ApplicationError('UPDATE_STATE_CONFLICT', 409);
  }

  async getKnownChat(chatId) {
    return getKnownChatWith(this.#query.bind(this), chatId);
  }

  async upsertTelegramUserStart({ userId, username, displayName, now = new Date() }) {
    const id = normalizePositiveTelegramId(userId);
    const timestamp = normalizeTimestamp(now);
    if (username !== null && username !== undefined
        && (typeof username !== 'string' || username.length > 64)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (displayName !== null && displayName !== undefined
        && (typeof displayName !== 'string' || Array.from(displayName).length > 128)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const result = await this.#query(`
      insert into app_private.telegram_users (user_id, username, display_name, flow_state, last_seen_at, updated_at)
      values ($1::bigint, $2, $3, 'active', $4::timestamptz, $4::timestamptz)
      on conflict (user_id) do update set
        flow_state = case app_private.telegram_users.flow_state
          when 'blocked' then 'blocked' when 'active' then 'awaiting_consent' else 'active' end,
        username = coalesce(excluded.username, app_private.telegram_users.username),
        display_name = coalesce(excluded.display_name, app_private.telegram_users.display_name),
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at
      returning user_id::text, public_number, flow_state, menu_chat_id::text, menu_message_id::text,
        menu_page, consent_at::text, username, display_name
    `, [id, username ?? null, displayName ?? null, timestamp]);
    if (result.rowCount !== 1) throw storageUnavailable();
    return mapTelegramUser(result.rows[0]);
  }

  async updateTelegramMenu({ userId, chatId, messageId, page, now = new Date() }) {
    const id = normalizePositiveTelegramId(userId);
    const timestamp = normalizeTimestamp(now);
    const chat = chatId === null || chatId === undefined ? null : normalizeTelegramChatId(chatId);
    const message = messageId === null || messageId === undefined ? null : normalizePositiveTelegramId(messageId);
    if (page !== undefined && page !== null && !['main', 'help', 'status'].includes(page)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const result = await this.#query(`
      update app_private.telegram_users
      set menu_chat_id = coalesce($2::bigint, menu_chat_id),
        menu_message_id = case when $3::bigint is null then menu_message_id else $3::bigint end,
        menu_page = coalesce($4, menu_page),
        updated_at = $5::timestamptz
      where user_id = $1::bigint
      returning user_id::text
    `, [id, chat, message, page ?? null, timestamp]);
    if (result.rowCount !== 1) throw new ApplicationError('USER_NOT_FOUND', 404);
  }

  async getTelegramUser(userId) {
    const id = normalizePositiveTelegramId(userId);
    const result = await this.#query(`
      select user_id::text, public_number, flow_state, menu_chat_id::text, menu_message_id::text,
        menu_page, consent_at::text, username, display_name, last_seen_at::text
      from app_private.telegram_users where user_id = $1::bigint
    `, [id]);
    return mapTelegramUser(result.rows[0]);
  }

  async countUserSubmissions(userId) {
    const id = normalizePositiveTelegramId(userId);
    const result = await this.#query(`
      select state, count(*)::integer as count
      from app_private.submissions where source_user_id = $1::bigint
      group by state
    `, [id]);
    return result.rows.map((row) => Object.freeze({ state: row.state, count: Number(row.count) }));
  }

  async isUserRateLimited(bucketHash, now = new Date()) {
    const bucket = requireHash(bucketHash);
    const timestamp = normalizeTimestamp(now);
    const result = await this.#query(`
      select blocked_until from app_private.user_rate_limits where bucket_hash = $1
    `, [bucket]);
    const blockedUntil = result.rows[0]?.blocked_until;
    return Boolean(blockedUntil && new Date(blockedUntil).getTime() > Date.parse(timestamp));
  }

  async recordUserRateLimit({ bucketHash, limit, windowSeconds, now = new Date() }) {
    const bucket = requireHash(bucketHash);
    const timestamp = normalizeTimestamp(now);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000
        || !Number.isSafeInteger(windowSeconds) || windowSeconds < 10 || windowSeconds > 86_400) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    await this.#query(`
      insert into app_private.user_rate_limits (bucket_hash, window_started_at, attempt_count, updated_at)
      values ($1, $2::timestamptz, 1, $2::timestamptz)
      on conflict (bucket_hash) do update set
        window_started_at = case
          when app_private.user_rate_limits.window_started_at
            <= $2::timestamptz - make_interval(secs => $4)
          then $2::timestamptz else app_private.user_rate_limits.window_started_at end,
        attempt_count = case
          when app_private.user_rate_limits.window_started_at
            <= $2::timestamptz - make_interval(secs => $4)
          then 1 else app_private.user_rate_limits.attempt_count + 1 end,
        blocked_until = case
          when app_private.user_rate_limits.window_started_at
            <= $2::timestamptz - make_interval(secs => $4)
            then null
          when app_private.user_rate_limits.attempt_count + 1 >= $3
            then $2::timestamptz + make_interval(secs => $4)
          else app_private.user_rate_limits.blocked_until end,
        updated_at = $2::timestamptz
    `, [bucket, timestamp, limit, windowSeconds]);
    await this.#query(
      'delete from app_private.user_rate_limits where updated_at < $1::timestamptz - interval \'1 day\'',
      [timestamp],
    );
  }

  async enqueueJob({ dedupeKey, jobType, payload, availableAt, priority = 100 }) {
    if (typeof dedupeKey !== 'string' || dedupeKey.length < 1 || dedupeKey.length > 160) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (typeof jobType !== 'string' || ![
      'moderation_copy', 'publish', 'delete', 'reconcile',
      'intake_copy', 'moderation_card', 'card_update', 'notify',
      'menu_send', 'menu_edit', 'callback_answer',
    ].includes(jobType)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (!Number.isSafeInteger(priority) || priority < 0 || priority > 1000) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const available = availableAt === undefined || availableAt === null
      ? new Date().toISOString() : normalizeTimestamp(availableAt);
    let serialized;
    try {
      serialized = JSON.stringify(payload);
    } catch {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > 16_384) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const result = await this.#query(`
      insert into app_private.outbox_jobs (dedupe_key, job_type, payload, available_at, priority)
      values ($1, $2, $3::jsonb, $4::timestamptz, $5)
      on conflict (dedupe_key) do nothing
      returning id
    `, [dedupeKey, jobType, serialized, available, priority]);
    return result.rowCount === 1;
  }

  async appendAlbumMessages({ mediaGroupId, chatId, userId, messageIds, availableAt }) {
    if (typeof mediaGroupId !== 'string' || mediaGroupId.length < 1 || mediaGroupId.length > 64) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const chat = normalizeTelegramChatId(chatId);
    const user = normalizePositiveTelegramId(userId);
    if (!Array.isArray(messageIds) || messageIds.length < 1 || messageIds.length > 100) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const normalizedIds = messageIds.map((id) => normalizePositiveTelegramId(id));
    const available = normalizeTimestamp(availableAt);
    const baseKey = `album:${mediaGroupId}`;
    const payload = {
      chatId: chat,
      userId: user,
      messageIds: normalizedIds,
      mediaGroupId,
      intakeKey: baseKey,
      kind: 'album',
    };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const appended = await this.#query(`
        update app_private.outbox_jobs
        set payload = jsonb_set(
            payload,
            '{messageIds}',
            (payload -> 'messageIds')::jsonb || $2::jsonb
          ),
          available_at = $3::timestamptz,
          updated_at = $3::timestamptz
        where dedupe_key = $1 and status = 'pending'
        returning id
      `, [baseKey, JSON.stringify(normalizedIds), available]);
      if (appended.rowCount === 1) return 'appended';

      const existing = await this.#query(
        'select status from app_private.outbox_jobs where dedupe_key = $1',
        [baseKey],
      );
      if (existing.rowCount === 0) {
        const queued = await this.enqueueJob({
          dedupeKey: baseKey,
          jobType: 'intake_copy',
          payload,
          availableAt: available,
          priority: 40,
        });
        if (queued) return 'queued';
        continue;
      }
      // The collector job was already claimed: queue this message as its own intake so
      // nothing is silently dropped, then stop.
      const queuedSplit = await this.enqueueJob({
        dedupeKey: `${baseKey}:${normalizedIds[0]}`,
        jobType: 'intake_copy',
        payload: { ...payload, intakeKey: `${baseKey}:${normalizedIds[0]}` },
        availableAt: available,
        priority: 40,
      });
      return queuedSplit ? 'queued' : 'appended';
    }
    throw new ApplicationError('OUTBOX_ENQUEUE_CONFLICT', 409);
  }

  async insertSubmissionForIntake(record) {
    const intakeKey = requireIntakeKey(record?.intakeKey);
    const sourceUserId = normalizePositiveTelegramId(record?.sourceUserId);
    const sourceChatId = normalizeTelegramChatId(record?.sourceChatId);
    const stagingChatId = normalizeTelegramChatId(record?.stagingChatId);
    const sourceMessageIds = requireMessageIdList(record?.sourceMessageIds);
    const stagingMessageIds = requireMessageIdList(record?.stagingMessageIds);
    // An explicit id lets the caller put decision buttons on the copied message before
    // the row exists; the callback payload must already carry the submission id.
    const explicitId = record?.id === null || record?.id === undefined ? null : requireAdminId(record.id);
    if (record.contentKind !== null && record.contentKind !== undefined
        && (typeof record.contentKind !== 'string' || record.contentKind.length > 32)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (record.mediaGroupId !== null && record.mediaGroupId !== undefined
        && (typeof record.mediaGroupId !== 'string' || record.mediaGroupId.length > 64)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const inserted = await this.#query(`
      insert into app_private.submissions
        (id, intake_key, public_case_number, source_user_id, source_chat_id, source_message_ids,
         staging_chat_id, staging_message_ids, content_kind, media_group_id, state, version)
      values (
        coalesce($9::uuid, gen_random_uuid()),
        $1, nextval('app_private.public_case_number_seq'), $2::bigint, $3::bigint, $4::bigint[],
        $5::bigint, $6::bigint[], $7, $8, 'pending_review', 0
      )
      on conflict (intake_key) do nothing
      returning id::text, public_case_number, state, version
    `, [
      intakeKey, sourceUserId, sourceChatId, sourceMessageIds,
      stagingChatId, stagingMessageIds, record.contentKind ?? null, record.mediaGroupId ?? null,
      explicitId,
    ]);
    if (inserted.rowCount === 1) {
      return Object.freeze({ ...mapSubmissionRow(inserted.rows[0]), created: true });
    }
    const existing = await this.#query(`
      select id::text, public_case_number, state, version
      from app_private.submissions where intake_key = $1
    `, [intakeKey]);
    if (existing.rowCount !== 1) throw storageUnavailable();
    return Object.freeze({ ...mapSubmissionRow(existing.rows[0]), created: false });
  }

  async getSubmissionByIntakeKey(intakeKey) {
    const key = requireIntakeKey(intakeKey);
    const result = await this.#query(`
      select id::text, public_case_number, state, version, staging_card_message_id::text,
        staging_chat_id::text, staging_message_ids, source_user_id::text, content_kind
      from app_private.submissions where intake_key = $1
    `, [key]);
    const row = result.rows[0];
    if (!row) return null;
    return Object.freeze({
      id: row.id,
      publicCaseNumber: row.public_case_number === null ? null : Number(row.public_case_number),
      state: row.state,
      version: Number(row.version),
      stagingCardMessageId: row.staging_card_message_id ?? null,
      stagingChatId: row.staging_chat_id,
      stagingMessageIds: Object.freeze([...(row.staging_message_ids ?? [])]),
      sourceUserId: row.source_user_id,
      contentKind: row.content_kind ?? null,
    });
  }

  async setSubmissionStagingCard({ submissionId, cardMessageId, now = new Date() }) {
    const id = requireAdminId(submissionId);
    const card = normalizePositiveTelegramId(cardMessageId);
    const timestamp = normalizeTimestamp(now);
    const result = await this.#query(`
      update app_private.submissions
      set staging_card_message_id = $2::bigint, updated_at = $3::timestamptz
      where id = $1::uuid and staging_card_message_id is null
      returning id::text
    `, [id, card, timestamp]);
    return result.rowCount === 1;
  }

  async listSubmissions({ state = null, limit = 50 } = {}) {
    if (state !== null && !['pending_review', 'approved', 'rejected', 'publishing', 'published', 'publish_uncertain'].includes(state)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const bounded = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 50;
    const result = await this.#query(`
      select id::text, public_case_number, source_user_id::text, source_chat_id::text,
        source_message_ids, staging_chat_id::text, staging_message_ids, staging_card_message_id::text,
        state, content_kind, media_group_id, decision_by::text, decided_at::text,
        version, created_at::text, updated_at::text
      from app_private.submissions
      where ($1::text is null or state = $1)
      order by created_at desc
      limit $2
    `, [state, bounded]);
    return result.rows.map(mapSubmissionDetail);
  }

  async getSubmission(submissionId) {
    const id = requireAdminId(submissionId);
    const result = await this.#query(`
      select id::text, public_case_number, source_user_id::text, source_chat_id::text,
        source_message_ids, staging_chat_id::text, staging_message_ids, staging_card_message_id::text,
        state, content_kind, media_group_id, decision_by::text, decided_at::text,
        version, created_at::text, updated_at::text
      from app_private.submissions where id = $1::uuid
    `, [id]);
    return mapSubmissionDetail(result.rows[0]);
  }

  async markSubmissionPublishing({ submissionId, now = new Date() }) {
    const id = requireAdminId(submissionId);
    const timestamp = normalizeTimestamp(now);
    const result = await this.#query(`
      update app_private.submissions
      set state = 'publishing', updated_at = $2::timestamptz
      where id = $1::uuid and state = 'approved'
      returning id::text, state, version
    `, [id, timestamp]);
    if (result.rowCount !== 1) throw new ApplicationError('SUBMISSION_STATE_CONFLICT', 409);
    return mapSubmissionRow(result.rows[0]);
  }

  async markSubmissionPublished({ submissionId, messageIds, sendAsPeer, now = new Date() }) {
    const id = requireAdminId(submissionId);
    const ids = requireMessageIdList(messageIds);
    if (typeof sendAsPeer !== 'string' || sendAsPeer.length < 1 || sendAsPeer.length > 256) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const timestamp = normalizeTimestamp(now);
    const result = await this.#query(`
      update app_private.submissions
      set state = 'published', published_message_ids = $2::bigint[],
        publish_send_as_peer = $3, updated_at = $4::timestamptz
      where id = $1::uuid and state in ('approved', 'publishing')
      returning id::text, state, version
    `, [id, ids, sendAsPeer, timestamp]);
    if (result.rowCount !== 1) throw new ApplicationError('SUBMISSION_STATE_CONFLICT', 409);
    return mapSubmissionRow(result.rows[0]);
  }

  async markSubmissionPublishUncertain({ submissionId, now = new Date() }) {
    const id = requireAdminId(submissionId);
    const timestamp = normalizeTimestamp(now);
    const result = await this.#query(`
      update app_private.submissions
      set state = 'publish_uncertain', updated_at = $2::timestamptz
      where id = $1::uuid and state in ('approved', 'publishing')
      returning id::text, state, version
    `, [id, timestamp]);
    if (result.rowCount !== 1) throw new ApplicationError('SUBMISSION_STATE_CONFLICT', 409);
    return mapSubmissionRow(result.rows[0]);
  }

  async upsertTelegramAdmin({ userId, label, addedBy, now = new Date() }) {
    const id = normalizePositiveTelegramId(userId);
    const actor = addedBy === null || addedBy === undefined ? null : requireAdminId(addedBy);
    if (typeof label !== 'string' || label.length < 1 || label.length > 64) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const timestamp = normalizeTimestamp(now);
    await this.#query(`
      insert into app_private.telegram_admins (user_id, label, added_by, active, updated_at)
      values ($1::bigint, $2, $3::uuid, true, $4::timestamptz)
      on conflict (user_id) do update set
        label = excluded.label,
        added_by = coalesce(excluded.added_by, app_private.telegram_admins.added_by),
        active = true,
        updated_at = excluded.updated_at
    `, [id, label, actor, timestamp]);
  }

  async deleteTelegramAdmin({ userId }) {
    const id = normalizePositiveTelegramId(userId);
    const result = await this.#query(
      'delete from app_private.telegram_admins where user_id = $1::bigint returning user_id',
      [id],
    );
    return result.rowCount === 1;
  }

  async listTelegramAdmins() {
    const result = await this.#query(`
      select user_id::text, label, active, updated_at::text
      from app_private.telegram_admins where active = true
      order by updated_at desc
      limit 200
    `);
    return result.rows.map((row) => Object.freeze({
      userId: row.user_id,
      label: row.label,
      active: row.active === true,
      updatedAt: row.updated_at,
    }));
  }

  async getTelegramAdmin(userId) {
    const id = normalizePositiveTelegramId(userId);
    const result = await this.#query(`
      select user_id::text, label, active
      from app_private.telegram_admins where user_id = $1::bigint and active = true
    `, [id]);
    const row = result.rows[0];
    return row ? Object.freeze({ userId: row.user_id, label: row.label, active: true }) : null;
  }

  async listDestinationBindings() {
    const result = await this.#query(`
      select d.environment, d.purpose, d.chat_id::text, d.verified_at::text, d.updated_at::text,
        c.chat_type, c.title, c.username, c.active
      from app_private.destination_bindings d
      join app_private.known_chats c on c.chat_id = d.chat_id
      order by d.environment, d.purpose
    `);
    return result.rows.map((row) => Object.freeze({
      environment: row.environment,
      purpose: row.purpose,
      chatId: row.chat_id,
      chatType: row.chat_type,
      title: row.title,
      username: row.username,
      active: row.active === true,
      verifiedAt: row.verified_at,
      updatedAt: row.updated_at,
    }));
  }

  async listKnownChats({ activeOnly = true } = {}) {
    const result = await this.#query(`
      select chat_id::text, chat_type, title, username, evidence_update_types, bot_status,
        can_post_messages, active, last_seen_at::text
      from app_private.known_chats
      where ($1 = false or active = true)
      order by last_seen_at desc
      limit 200
    `, [activeOnly]);
    return result.rows.map(mapKnownChat);
  }

  /**
   * The single chat the logged-in Owner account forwards approved anonymous messages
   * to. It is not a destination binding: the target is any dialog of that account and
   * the bot does not have to know it, so there is no known_chats row to join.
   */
  async getOwnerForwardDestination() {
    const result = await this.#query(`
      select peer_key, chat_id::text, chat_type, title, username,
        verified_at::text, updated_at::text
      from app_private.owner_forward_destinations where singleton_id = 1
    `);
    const row = result.rows[0];
    if (!row) return null;
    return Object.freeze({
      peerKey: row.peer_key,
      chatId: row.chat_id,
      chatType: row.chat_type,
      title: row.title,
      username: row.username,
      active: true,
      verifiedAt: row.verified_at,
      updatedAt: row.updated_at,
    });
  }

  async upsertOwnerForwardDestination(selection) {
    const peerKey = selection?.peerKey;
    if (typeof peerKey !== 'string' || !/^(self|user|chat|channel):[1-9]\d{0,18}$/.test(peerKey)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const chatId = normalizeTelegramChatId(selection?.chatId);
    if (!['self', 'private', 'group', 'supergroup', 'channel'].includes(selection?.chatType)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const actorId = requireAdminId(selection?.changedBy);
    const verifiedAt = normalizeTimestamp(selection?.verifiedAt);
    const title = selection?.title ?? null;
    if (title !== null && (typeof title !== 'string' || title.length < 1 || title.length > 256)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const username = selection?.username ?? null;
    if (username !== null
        && (typeof username !== 'string' || !/^[A-Za-z0-9_]{4,32}$/.test(username))) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    await this.#query(`
      insert into app_private.owner_forward_destinations (
        singleton_id, peer_key, chat_id, chat_type, title, username, changed_by, verified_at
      ) values (1, $1, $2::bigint, $3, $4, $5, $6::uuid, $7::timestamptz)
      on conflict (singleton_id) do update set
        peer_key = excluded.peer_key,
        chat_id = excluded.chat_id,
        chat_type = excluded.chat_type,
        title = excluded.title,
        username = excluded.username,
        changed_by = excluded.changed_by,
        verified_at = excluded.verified_at,
        updated_at = now()
    `, [peerKey, chatId, selection.chatType, title, username, actorId, verifiedAt]);
  }

  async clearOwnerForwardDestination() {
    const result = await this.#query(
      'delete from app_private.owner_forward_destinations where singleton_id = 1',
    );
    return result.rowCount === 1;
  }

  async getDestinationBinding({ environment, purpose }) {
    if (!['staging', 'production'].includes(environment) || !['publish', 'moderation'].includes(purpose)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const result = await this.#query(`
      select d.environment, d.purpose, d.chat_id::text, d.mtproto_peer_id, d.send_as_verified_at::text,
        d.verified_at::text, c.chat_type, c.title, c.username, c.active
      from app_private.destination_bindings d
      join app_private.known_chats c on c.chat_id = d.chat_id
      where d.environment = $1 and d.purpose = $2
    `, [environment, purpose]);
    const row = result.rows[0];
    if (!row) return null;
    return Object.freeze({
      environment: row.environment,
      purpose: row.purpose,
      chatId: row.chat_id,
      chatType: row.chat_type,
      title: row.title,
      username: row.username,
      active: row.active === true,
      mtprotoPeerId: row.mtproto_peer_id,
      sendAsVerifiedAt: row.send_as_verified_at,
      verifiedAt: row.verified_at,
    });
  }

  async claimOutboxJob({ leaseOwner, now = new Date(), leaseMs = 30_000, excludeJobTypes = [] }) {
    if (typeof leaseOwner !== 'string' || leaseOwner.length < 1 || leaseOwner.length > 64) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 300_000) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    if (!Array.isArray(excludeJobTypes) || excludeJobTypes.length > 16
        || excludeJobTypes.some((type) => typeof type !== 'string' || type.length > 32)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const timestamp = normalizeTimestamp(now);
    const result = await this.#query(`
      with claimed as (
        select id from app_private.outbox_jobs
        where status = 'pending'
          and available_at <= $1::timestamptz
          and (locked_until is null or locked_until <= $1::timestamptz)
          and job_type <> all($4::text[])
        order by priority asc, available_at asc, created_at asc
        limit 1
        for update skip locked
      )
      update app_private.outbox_jobs job
      set status = 'processing',
        locked_until = $1::timestamptz + make_interval(secs => $2),
        lease_owner = $3,
        attempts = job.attempts + 1,
        last_error = null,
        updated_at = $1::timestamptz
      from claimed
      where job.id = claimed.id
      returning job.id::text, job.dedupe_key, job.job_type, job.payload,
        job.attempts, job.priority
    `, [timestamp, leaseMs / 1000, leaseOwner, excludeJobTypes]);
    const row = result.rows[0];
    if (!row) return null;
    return Object.freeze({
      id: row.id,
      dedupeKey: row.dedupe_key,
      jobType: row.job_type,
      payload: row.payload,
      attempts: Number(row.attempts),
      priority: Number(row.priority),
    });
  }

  async completeOutboxJob({ jobId, result: jobResult = null, now = new Date() }) {
    const id = requireAdminId(jobId);
    const timestamp = normalizeTimestamp(now);
    let serialized = null;
    if (jobResult !== null && jobResult !== undefined) {
      try {
        serialized = JSON.stringify(jobResult);
      } catch {
        throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
      }
      if (Buffer.byteLength(serialized, 'utf8') > 16_384) {
        throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
      }
    }
    const updated = await this.#query(`
      update app_private.outbox_jobs
      set status = 'complete', result = $2::jsonb, locked_until = null, lease_owner = null,
        last_error = null, updated_at = $3::timestamptz
      where id = $1::uuid and status = 'processing'
      returning id
    `, [id, serialized, timestamp]);
    if (updated.rowCount !== 1) throw new ApplicationError('OUTBOX_JOB_STATE_CONFLICT', 409);
  }

  async deferOutboxJob({ jobId, availableAt, lastError = null, now = new Date() }) {
    const id = requireAdminId(jobId);
    const available = normalizeTimestamp(availableAt);
    const timestamp = normalizeTimestamp(now);
    const error = sanitizeLastError(lastError);
    const updated = await this.#query(`
      update app_private.outbox_jobs
      set status = 'pending', available_at = $2::timestamptz, locked_until = null,
        lease_owner = null, last_error = $3, updated_at = $4::timestamptz
      where id = $1::uuid and status = 'processing'
      returning id
    `, [id, available, error, timestamp]);
    if (updated.rowCount !== 1) throw new ApplicationError('OUTBOX_JOB_STATE_CONFLICT', 409);
  }

  async failOutboxJob({ jobId, lastError, giveUp = false, now = new Date() }) {
    const id = requireAdminId(jobId);
    const timestamp = normalizeTimestamp(now);
    const error = sanitizeLastError(lastError);
    const updated = await this.#query(`
      update app_private.outbox_jobs
      set status = $2, available_at = case when $2 = 'pending'
          then $3::timestamptz else available_at end,
        locked_until = null, lease_owner = null, last_error = $4, updated_at = $5::timestamptz
      where id = $1::uuid and status = 'processing'
      returning id
    `, [id, giveUp ? 'failed' : 'pending', timestamp, error, timestamp]);
    if (updated.rowCount !== 1) throw new ApplicationError('OUTBOX_JOB_STATE_CONFLICT', 409);
  }

  async markOutboxUncertain({ jobId, lastError, now = new Date() }) {
    const id = requireAdminId(jobId);
    const timestamp = normalizeTimestamp(now);
    const error = sanitizeLastError(lastError);
    const updated = await this.#query(`
      update app_private.outbox_jobs
      set status = 'uncertain', locked_until = null, lease_owner = null,
        last_error = $2, updated_at = $3::timestamptz
      where id = $1::uuid and status = 'processing'
      returning id
    `, [id, error, timestamp]);
    if (updated.rowCount !== 1) throw new ApplicationError('OUTBOX_JOB_STATE_CONFLICT', 409);
  }

  async getOutboxSummary() {
    const statusRows = await this.#query(`
      select status, count(*)::integer as count
      from app_private.outbox_jobs group by status
    `);
    const blockedRows = await this.#query(`
      select count(*)::integer as count
      from app_private.outbox_jobs
      where job_type = 'publish' and status = 'pending' and last_error like 'PUBLISH_BLOCKED%'
    `);
    const recent = await this.#query(`
      select id::text, job_type, status, attempts, priority, last_error,
        available_at::text, updated_at::text
      from app_private.outbox_jobs
      order by updated_at desc
      limit 30
    `);
    const byStatus = { pending: 0, processing: 0, complete: 0, uncertain: 0, failed: 0 };
    for (const row of statusRows.rows) {
      if (Object.hasOwn(byStatus, row.status)) byStatus[row.status] = Number(row.count);
    }
    return Object.freeze({
      byStatus,
      blockedPublish: Number(blockedRows.rows[0]?.count ?? 0),
      recent: recent.rows.map((row) => Object.freeze({
        id: row.id,
        jobType: row.job_type,
        status: row.status,
        attempts: Number(row.attempts),
        priority: Number(row.priority),
        lastError: row.last_error,
        availableAt: row.available_at,
        updatedAt: row.updated_at,
      })),
    });
  }

  async getOwnerSession() {
    const result = await this.#query(`
      select owner_user_id::text, status, connected_at::text, last_verified_at::text, updated_at::text,
        (vault_secret_id is not null) as has_session
      from app_private.owner_sessions where singleton_id = 1
    `);
    const row = result.rows[0];
    if (!row) return Object.freeze({ status: 'disconnected', ownerUserId: null, hasSession: false });
    return Object.freeze({
      status: row.status,
      ownerUserId: row.owner_user_id,
      connectedAt: row.connected_at,
      lastVerifiedAt: row.last_verified_at,
      updatedAt: row.updated_at,
      hasSession: row.has_session === true,
    });
  }

  async createOwnerVaultSecret({ secret, description }) {
    if (typeof secret !== 'string' || secret.length < 1 || secret.length > 16_384
        || typeof description !== 'string' || description.length > 256) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const result = await this.#query(
      'select app_private.create_owner_vault_secret($1::text, $2::text)::text as id',
      [secret, description],
    );
    const id = result.rows[0]?.id;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) throw storageUnavailable();
    return id;
  }

  async connectOwnerSession({ ownerUserId, vaultSecretId, connectedAt }) {
    const userId = normalizePositiveTelegramId(ownerUserId);
    if (typeof vaultSecretId !== 'string' || !UUID_PATTERN.test(vaultSecretId)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const timestamp = normalizeTimestamp(connectedAt);
    await this.#query(
      'select app_private.set_owner_session_connected($1::bigint, $2::uuid, $3::timestamptz)',
      [userId, vaultSecretId, timestamp],
    );
  }

  async disconnectOwnerSession({ status = 'disconnected', disconnectedAt = new Date() }) {
    if (!['disconnected', 'revoked', 'error'].includes(status)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const timestamp = normalizeTimestamp(disconnectedAt);
    await this.#query(
      'select app_private.set_owner_session_disconnected($1::timestamptz, $2)',
      [timestamp, status],
    );
  }

  async getOwnerVaultSecret() {
    const result = await this.#query('select app_private.get_owner_vault_secret() as decrypted_secret');
    const secret = result.rows[0]?.decrypted_secret;
    if (secret === undefined || secret === null) return null;
    if (typeof secret !== 'string' || secret.length > 65_536) throw storageUnavailable();
    return secret;
  }

  async deleteOwnerVaultSecret(secretId) {
    if (typeof secretId !== 'string' || !UUID_PATTERN.test(secretId)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    await this.#query('select app_private.delete_owner_vault_secret($1::uuid)', [secretId]);
  }

  async setBotIntegration({ botUserId, botUsername, vaultSecretId, updatedBy }) {
    const actorId = requireAdminId(updatedBy);
    const userId = normalizePositiveTelegramId(botUserId);
    if (typeof vaultSecretId !== 'string' || !UUID_PATTERN.test(vaultSecretId)
        || (botUsername !== null && botUsername !== undefined
          && (typeof botUsername !== 'string' || botUsername.length < 1 || botUsername.length > 64))) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    await this.#query(`
      insert into app_private.bot_integrations
        (singleton_id, bot_user_id, bot_username, vault_secret_id, status, updated_by, updated_at)
      values (1, $1::bigint, $2, $3::uuid, 'active', $4::uuid, now())
      on conflict (singleton_id) do update set
        bot_user_id = excluded.bot_user_id,
        bot_username = excluded.bot_username,
        vault_secret_id = excluded.vault_secret_id,
        status = 'active',
        updated_by = excluded.updated_by,
        updated_at = now()
    `, [userId, botUsername ?? null, vaultSecretId, actorId]);
  }

  async disableBotIntegration({ updatedBy }) {
    const actorId = requireAdminId(updatedBy);
    await this.#query(`
      insert into app_private.bot_integrations
        (singleton_id, bot_user_id, bot_username, vault_secret_id, status, updated_by, updated_at)
      values (1, null, null, null, 'disabled', $1::uuid, now())
      on conflict (singleton_id) do update set
        bot_user_id = null,
        bot_username = null,
        vault_secret_id = null,
        status = 'disabled',
        updated_by = excluded.updated_by,
        updated_at = now()
    `, [actorId]);
  }

  async upsertDestination(selection) {
    const chatId = normalizeTelegramChatId(selection?.chatId);
    const actorId = requireAdminId(selection?.changedBy);
    const verifiedAt = normalizeTimestamp(selection?.verifiedAt);
    if (!['staging', 'production'].includes(selection?.environment)
        || !['publish', 'moderation'].includes(selection?.purpose)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    // The send-as peer is part of the destination configuration: the publisher
    // refuses to post when it is missing. The table constraint requires the peer
    // and its verification timestamp to be set (or cleared) together.
    const mtprotoPeerId = selection?.mtprotoPeerId ?? null;
    if (mtprotoPeerId !== null
        && (typeof mtprotoPeerId !== 'string' || mtprotoPeerId.length < 1
          || mtprotoPeerId.length > 256 || /\s/.test(mtprotoPeerId))) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const rawSendAsVerifiedAt = selection?.sendAsVerifiedAt ?? null;
    if ((mtprotoPeerId === null) !== (rawSendAsVerifiedAt === null)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    const sendAsVerifiedAt = rawSendAsVerifiedAt === null
      ? null : normalizeTimestamp(rawSendAsVerifiedAt);
    await this.#query(`
      insert into app_private.destination_bindings (
        environment, purpose, chat_id, changed_by, verified_at, mtproto_peer_id, send_as_verified_at
      ) values ($1, $2, $3::bigint, $4::uuid, $5::timestamptz, $6, $7::timestamptz)
      on conflict (environment, purpose) do update set
        chat_id = excluded.chat_id,
        changed_by = excluded.changed_by,
        verified_at = excluded.verified_at,
        mtproto_peer_id = excluded.mtproto_peer_id,
        send_as_verified_at = excluded.send_as_verified_at,
        updated_at = now()
    `, [
      selection.environment, selection.purpose, chatId, actorId, verifiedAt,
      mtprotoPeerId, sendAsVerifiedAt,
    ]);
  }

  async appendAudit(event) {
    const actorAdminId = event?.actorAdminId === null || event?.actorAdminId === undefined
      ? null
      : requireAdminId(event.actorAdminId);
    if (typeof event.action !== 'string' || event.action.length < 1 || event.action.length > 80
        || typeof event.resourceType !== 'string' || event.resourceType.length < 1 || event.resourceType.length > 80
        || (event.resourceId !== null && event.resourceId !== undefined
          && (typeof event.resourceId !== 'string' || event.resourceId.length > 256))) {
      throw new ApplicationError('INVALID_AUDIT_EVENT', 400);
    }
    const metadata = serializeAuditMetadata(event.metadata ?? {});
    await this.#query(`
      insert into app_private.audit_events
        (actor_admin_id, action, resource_type, resource_id, metadata)
      values ($1::uuid, $2, $3, $4, $5::jsonb)
    `, [actorAdminId, event.action, event.resourceType, event.resourceId ?? null, metadata]);
  }
}

async function getKnownChatWith(query, chatId) {
  const normalizedId = normalizeTelegramChatId(chatId);
  const result = await query(`
    select chat_id::text, chat_type, title, username, evidence_update_types, bot_status,
      can_post_messages, last_seen_update_id::text, last_seen_at, active
    from app_private.known_chats
    where chat_id = $1::bigint
  `, [normalizedId]);
  return mapKnownChat(result.rows[0]);
}

/** Postgres implementation of the transaction contracts used by ingestion and destination services. */
export class PostgresRepository {
  #pool;

  constructor({ pool } = {}) {
    if (!pool || typeof pool.query !== 'function' || typeof pool.connect !== 'function') {
      throw new TypeError('A pg-compatible pool is required');
    }
    this.#pool = pool;
  }

  async getAdminByUsername(username) {
    const normalized = requireUsername(username);
    const query = async (text, parameters) => {
      try {
        return await this.#pool.query(text, parameters);
      } catch {
        throw storageUnavailable();
      }
    };
    const result = await query(`
      select id::text, username, password_hash, role, status, must_rotate_credentials,
        must_enroll_backup_passkey, failed_login_attempts, locked_until
      from app_private.admin_accounts where lower(username) = $1
    `, [normalized]);
    return mapAdminAccount(result.rows[0]);
  }

  async getAdminById(adminId) {
    const id = requireAdminId(adminId);
    const query = async (text, parameters) => {
      try {
        return await this.#pool.query(text, parameters);
      } catch {
        throw storageUnavailable();
      }
    };
    const result = await query(`
      select id::text, username, password_hash, role, status, must_rotate_credentials,
        must_enroll_backup_passkey, failed_login_attempts, locked_until
      from app_private.admin_accounts where id = $1::uuid
    `, [id]);
    return mapAdminAccount(result.rows[0]);
  }

  async getWebAuthnCredentials(adminId) {
    const id = requireAdminId(adminId);
    let result;
    try {
      result = await this.#pool.query(`
        select credential_id, admin_id::text, public_key, sign_count::text, transports,
          credential_device_type, credential_backed_up, label
        from app_private.webauthn_credentials where admin_id = $1::uuid
        order by created_at asc
      `, [id]);
    } catch {
      throw storageUnavailable();
    }
    return Object.freeze(result.rows.map(mapWebAuthnCredential));
  }

  async getWebAuthnChallenge({ challenge, adminId, sessionTokenHash, ceremony, now = new Date() }) {
    const id = requireAdminId(adminId);
    const sessionHash = requireHash(sessionTokenHash);
    const timestamp = normalizeTimestamp(now);
    if (typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(challenge)
        || !['registration', 'authentication'].includes(ceremony)) {
      throw new ApplicationError('WEBAUTHN_CHALLENGE_INVALID', 401);
    }
    let result;
    try {
      result = await this.#pool.query(`
        select challenge, admin_id::text, session_token_hash, ceremony, expected_origin, rp_id, expires_at
        from app_private.webauthn_challenges
        where challenge = $1 and admin_id = $2::uuid and session_token_hash = $3
          and ceremony = $4 and consumed_at is null and expires_at > $5::timestamptz
      `, [challenge, id, sessionHash, ceremony, timestamp]);
    } catch {
      throw storageUnavailable();
    }
    const row = result.rows[0];
    return row ? Object.freeze({
      challenge: row.challenge,
      adminId: String(row.admin_id),
      sessionTokenHash: Buffer.from(row.session_token_hash),
      ceremony: row.ceremony,
      expectedOrigin: row.expected_origin,
      rpId: row.rp_id,
      expiresAt: new Date(row.expires_at).toISOString(),
    }) : null;
  }

  async getAdminSession(sessionTokenHash, now = new Date()) {
    const sessionHash = requireHash(sessionTokenHash);
    const timestamp = normalizeTimestamp(now);
    let result;
    try {
      result = await this.#pool.query(`
        select s.admin_id::text, a.username, a.role, a.status as admin_status,
          s.auth_level, s.step_up_verified_at, s.csrf_token_hash, s.expires_at,
          a.must_rotate_credentials, a.must_enroll_backup_passkey
        from app_private.admin_sessions s
        join app_private.admin_accounts a on a.id = s.admin_id
        where s.session_token_hash = $1 and s.revoked_at is null
          and s.expires_at > $2::timestamptz and a.status = 'active'
      `, [sessionHash, timestamp]);
    } catch {
      throw storageUnavailable();
    }
    return mapAdminSession(result.rows[0]);
  }

  async getBotIntegration() {
    let result;
    try {
      result = await this.#pool.query(`
        select status, bot_user_id::text, bot_username, vault_secret_id::text, updated_at
        from app_private.bot_integrations where singleton_id = 1
      `);
    } catch {
      throw storageUnavailable();
    }
    const row = result.rows[0];
    if (!row) return null;
    return Object.freeze({
      status: row.status,
      botUserId: row.bot_user_id === null ? null : String(row.bot_user_id),
      botUsername: row.bot_username ?? null,
      vaultSecretId: row.vault_secret_id ?? null,
      updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
    });
  }

  async getActiveBotToken() {
    let result;
    try {
      result = await this.#pool.query(`
        select app_private.get_active_bot_vault_secret() as decrypted_secret
      `);
    } catch {
      throw storageUnavailable();
    }
    const token = result.rows[0]?.decrypted_secret;
    if (token === undefined || token === null) return null;
    if (typeof token !== 'string' || token.length > 300) throw storageUnavailable();
    return token;
  }

  async createVaultSecret({ secret, name, description }) {
    if (typeof secret !== 'string' || secret.length < 1 || secret.length > 16_384
        || name !== 'telegram_bot_token'
        || typeof description !== 'string' || description.length > 256) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    let result;
    try {
      result = await this.#pool.query(`
        select app_private.create_bot_vault_secret($1::text, $2::text)::text as id
      `, [secret, description]);
    } catch {
      throw storageUnavailable();
    }
    const id = result.rows[0]?.id;
    if (typeof id !== 'string' || !UUID_PATTERN.test(id)) throw storageUnavailable();
    return id;
  }

  async deleteVaultSecret(secretId) {
    if (typeof secretId !== 'string' || !UUID_PATTERN.test(secretId)) {
      throw new ApplicationError('INVALID_STORAGE_INPUT', 400);
    }
    try {
      await this.#pool.query('select app_private.delete_unreferenced_bot_vault_secret($1::uuid)', [secretId]);
    } catch {
      throw storageUnavailable();
    }
  }

  async isAuthRateLimited(bucketHash, now = new Date()) {
    const bucket = requireHash(bucketHash);
    const timestamp = normalizeTimestamp(now);
    let result;
    try {
      result = await this.#pool.query(`
        select blocked_until from app_private.auth_rate_limits where bucket_hash = $1
      `, [bucket]);
    } catch {
      throw storageUnavailable();
    }
    const blockedUntil = result.rows[0]?.blocked_until;
    return Boolean(blockedUntil && new Date(blockedUntil).getTime() > Date.parse(timestamp));
  }

  async getKnownChat(chatId) {
    const query = async (text, parameters) => {
      try {
        return await this.#pool.query(text, parameters);
      } catch {
        throw storageUnavailable();
      }
    };
    return getKnownChatWith(query, chatId);
  }

  async transaction(work) {
    if (typeof work !== 'function') throw new TypeError('transaction work must be a function');
    let client;
    try {
      client = await this.#pool.connect();
    } catch {
      throw storageUnavailable();
    }

    let releaseError;
    try {
      try {
        await client.query('begin');
      } catch {
        throw storageUnavailable();
      }
      const result = await work(new PostgresTransaction(client));
      try {
        await client.query('commit');
      } catch {
        throw storageUnavailable();
      }
      return result;
    } catch (error) {
      try {
        await client.query('rollback');
      } catch (rollbackError) {
        releaseError = rollbackError;
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async close() {
    try {
      await this.#pool.end();
    } catch {
      throw storageUnavailable();
    }
  }
}
