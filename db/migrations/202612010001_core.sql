-- Supabase/PostgreSQL schema draft. This file has NOT been applied to any cloud project.
-- Run only through db/migrate.mjs after separate POC approval and a reviewed backup plan.
-- The runner owns the transaction/advisory lock and records this checksum atomically with the schema.

create schema if not exists app_private;
revoke all on schema app_private from public, anon, authenticated;
grant usage on schema app_private to service_role;

create table if not exists app_private.schema_migrations (
  version text primary key check (length(version) between 1 and 80),
  checksum bytea not null check (octet_length(checksum) = 32),
  applied_at timestamptz not null default now()
);

create table app_private.admin_accounts (
  id uuid primary key default gen_random_uuid(),
  username text not null check (length(username) between 3 and 64),
  password_hash text not null check (length(password_hash) between 40 and 512),
  role text not null check (role in ('superadmin', 'admin', 'moderator')),
  status text not null default 'active' check (status in ('active', 'disabled')),
  must_rotate_credentials boolean not null default true,
  must_enroll_backup_passkey boolean not null default true,
  failed_login_attempts integer not null default 0 check (failed_login_attempts >= 0),
  locked_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index admin_accounts_username_ci_idx
  on app_private.admin_accounts (lower(username));

create table app_private.auth_rate_limits (
  bucket_hash bytea primary key check (octet_length(bucket_hash) = 32),
  window_started_at timestamptz not null,
  attempt_count integer not null check (attempt_count >= 0),
  blocked_until timestamptz,
  updated_at timestamptz not null default now()
);

create index auth_rate_limits_updated_idx on app_private.auth_rate_limits (updated_at);

create table app_private.webauthn_credentials (
  credential_id text primary key,
  admin_id uuid not null references app_private.admin_accounts(id) on delete cascade,
  public_key bytea not null check (octet_length(public_key) between 32 and 4096),
  sign_count bigint not null default 0 check (sign_count >= 0),
  transports text[] not null default '{}',
  credential_device_type text not null default 'singleDevice' check (credential_device_type in ('singleDevice', 'multiDevice')),
  credential_backed_up boolean not null default false,
  label text not null check (length(label) between 1 and 80),
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create table app_private.admin_sessions (
  session_token_hash bytea primary key check (octet_length(session_token_hash) = 32),
  csrf_token_hash bytea not null check (octet_length(csrf_token_hash) = 32),
  admin_id uuid not null references app_private.admin_accounts(id) on delete cascade,
  auth_level text not null default 'password' check (auth_level in ('password', 'enrollment', 'full')),
  step_up_verified_at timestamptz,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  last_seen_at timestamptz not null default now()
);

create table app_private.webauthn_challenges (
  challenge text primary key check (length(challenge) between 20 and 128 and challenge ~ '^[A-Za-z0-9_-]+$'),
  admin_id uuid not null references app_private.admin_accounts(id) on delete cascade,
  session_token_hash bytea not null references app_private.admin_sessions(session_token_hash) on delete cascade check (octet_length(session_token_hash) = 32),
  ceremony text not null check (ceremony in ('registration', 'authentication')),
  expected_origin text not null,
  rp_id text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index webauthn_challenges_expiry_idx on app_private.webauthn_challenges (expires_at);

create table app_private.telegram_updates (
  update_id bigint primary key check (update_id >= 0),
  update_type text not null check (length(update_type) between 1 and 64),
  payload_sha256 bytea not null check (octet_length(payload_sha256) = 32),
  received_at timestamptz not null default now(),
  processed_at timestamptz
);

-- Deliberately stores only minimal chat metadata; never store complete Telegram updates here.
create table app_private.known_chats (
  chat_id bigint primary key check (chat_id <> 0),
  chat_type text not null check (chat_type in ('channel', 'group', 'supergroup')),
  title text check (title is null or length(title) <= 256),
  username text check (username is null or length(username) <= 64),
  evidence_update_types text[] not null default '{}',
  bot_status text check (bot_status is null or bot_status in ('creator', 'administrator', 'member', 'restricted', 'left', 'kicked')),
  can_post_messages boolean not null default false,
  last_seen_update_id bigint references app_private.telegram_updates(update_id),
  last_seen_at timestamptz not null default now(),
  last_verified_at timestamptz,
  active boolean not null default true
);

create table app_private.bot_integrations (
  singleton_id smallint primary key default 1 check (singleton_id = 1),
  bot_user_id bigint check (bot_user_id is null or bot_user_id > 0),
  bot_username text,
  vault_secret_id uuid,
  status text not null default 'not_configured' check (status in ('not_configured', 'active', 'invalid', 'disabled')),
  updated_by uuid references app_private.admin_accounts(id),
  updated_at timestamptz not null default now()
);

create table app_private.owner_sessions (
  singleton_id smallint primary key default 1 check (singleton_id = 1),
  owner_user_id bigint check (owner_user_id is null or owner_user_id > 0),
  vault_secret_id uuid,
  status text not null default 'disconnected' check (status in ('disconnected', 'connected', 'revoked', 'error')),
  connected_at timestamptz,
  last_verified_at timestamptz,
  updated_at timestamptz not null default now()
);

create table app_private.destination_bindings (
  environment text not null check (environment in ('staging', 'production')),
  purpose text not null check (purpose in ('publish', 'moderation')),
  chat_id bigint not null references app_private.known_chats(chat_id),
  mtproto_peer_id text,
  send_as_verified_at timestamptz,
  changed_by uuid not null references app_private.admin_accounts(id),
  verified_at timestamptz not null,
  updated_at timestamptz not null default now(),
  check ((send_as_verified_at is null) = (mtproto_peer_id is null)),

  primary key (environment, purpose)
);

create table app_private.submissions (
  id uuid primary key default gen_random_uuid(),
  public_case_number bigint unique,
  source_user_id bigint not null,
  source_chat_id bigint not null,
  source_message_ids bigint[] not null check (cardinality(source_message_ids) between 1 and 100),
  staging_chat_id bigint not null,
  staging_message_ids bigint[] not null check (cardinality(staging_message_ids) between 1 and 100),
  state text not null default 'pending_review' check (state in ('pending_review', 'approved', 'rejected', 'publishing', 'published', 'publish_uncertain')),
  decision_by uuid references app_private.admin_accounts(id),
  decided_at timestamptz,
  version integer not null default 0 check (version >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table app_private.outbox_jobs (
  id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique check (length(dedupe_key) between 1 and 160),
  job_type text not null check (job_type in ('moderation_copy', 'publish', 'delete', 'reconcile')),
  payload jsonb not null check (jsonb_typeof(payload) = 'object'),
  status text not null default 'pending' check (status in ('pending', 'processing', 'complete', 'uncertain', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  available_at timestamptz not null default now(),
  locked_until timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index outbox_jobs_ready_idx
  on app_private.outbox_jobs (available_at, created_at)
  where status in ('pending', 'uncertain');

create table app_private.audit_events (
  id bigint generated always as identity primary key,
  actor_admin_id uuid references app_private.admin_accounts(id),
  action text not null check (length(action) between 1 and 80),
  resource_type text not null check (length(resource_type) between 1 and 80),
  resource_id text,
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now(),
  check (not (metadata ?| array['token', 'password', 'secret', 'session', 'login_code', 'phone_code_hash']))
);

-- All business tables are private and RLS-enabled. The server-only service role is the
-- only application principal; never ship its key to browser code.
alter table app_private.schema_migrations enable row level security;
alter table app_private.admin_accounts enable row level security;
alter table app_private.auth_rate_limits enable row level security;
alter table app_private.webauthn_credentials enable row level security;
alter table app_private.webauthn_challenges enable row level security;
alter table app_private.admin_sessions enable row level security;
alter table app_private.telegram_updates enable row level security;
alter table app_private.known_chats enable row level security;
alter table app_private.bot_integrations enable row level security;
alter table app_private.owner_sessions enable row level security;
alter table app_private.destination_bindings enable row level security;
alter table app_private.submissions enable row level security;
alter table app_private.outbox_jobs enable row level security;
alter table app_private.audit_events enable row level security;

revoke all on all tables in schema app_private from public, anon, authenticated;
grant select, insert, update, delete on all tables in schema app_private to service_role;
grant usage, select on all sequences in schema app_private to service_role;

insert into app_private.schema_migrations (version, checksum)
values ('202612010001_core', decode('__MIGRATION_SHA256__', 'hex'));
