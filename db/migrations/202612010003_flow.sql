-- Incremental flow schema: user consent/menu state, admin allowlist, intake linkage,
-- outbox leasing and owner-session Vault accessors.
-- Applied only through db/migrate.mjs with transaction, advisory lock and checksum.
-- Migrations 202612010001_core and 202612010002_runtime_role must already be applied.

create sequence if not exists app_private.public_number_seq
  start with 100001;

create sequence if not exists app_private.public_case_number_seq
  start with 500001;

create table app_private.telegram_users (
  user_id bigint primary key check (user_id > 0),
  public_number bigint unique check (public_number > 0),
  username text check (username is null or length(username) <= 64),
  display_name text check (display_name is null or length(display_name) <= 128),
  flow_state text not null default 'awaiting_consent'
    check (flow_state in ('awaiting_consent', 'active', 'blocked')),
  menu_chat_id bigint,
  menu_message_id bigint,
  menu_page text not null default 'main' check (menu_page in ('main', 'help', 'status')),
  consent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table app_private.telegram_admins (
  user_id bigint primary key check (user_id > 0),
  label text not null check (length(label) between 1 and 64),
  added_by uuid references app_private.admin_accounts(id),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table app_private.user_rate_limits (
  bucket_hash bytea primary key check (octet_length(bucket_hash) = 32),
  window_started_at timestamptz not null,
  attempt_count integer not null check (attempt_count >= 0),
  blocked_until timestamptz,
  updated_at timestamptz not null default now()
);

create index user_rate_limits_updated_idx on app_private.user_rate_limits (updated_at);

create index telegram_users_flow_idx on app_private.telegram_users (flow_state);

alter table app_private.submissions
  add column decision_by_telegram_user_id bigint
    check (decision_by_telegram_user_id is null or decision_by_telegram_user_id > 0),
  add column intake_key text
    check (intake_key is null or length(intake_key) between 1 and 160),
  add column media_group_id text
    check (media_group_id is null or length(media_group_id) <= 64),
  add column staging_card_message_id bigint,
  add column content_kind text
    check (content_kind is null or length(content_kind) <= 32),
  add column publish_send_as_peer text,
  add column published_message_ids bigint[]
    check (published_message_ids is null or cardinality(published_message_ids) between 1 and 100);

create unique index submissions_intake_key_idx
  on app_private.submissions (intake_key);

alter table app_private.outbox_jobs
  add column priority integer not null default 100 check (priority >= 0 and priority <= 1000),
  add column result jsonb,
  add column last_error text
    check (last_error is null or length(last_error) <= 200),
  add column lease_owner text
    check (lease_owner is null or length(lease_owner) <= 64);

-- Extend the job vocabulary for the interactive flow. Existing rows keep their type.
alter table app_private.outbox_jobs
  drop constraint if exists outbox_jobs_job_type_check;
alter table app_private.outbox_jobs
  add constraint outbox_jobs_job_type_check
  check (job_type in (
    'moderation_copy', 'publish', 'delete', 'reconcile',
    'intake_copy', 'moderation_card', 'card_update', 'notify',
    'menu_send', 'menu_edit', 'callback_answer'
  ));

create index outbox_jobs_claim_idx
  on app_private.outbox_jobs (priority, available_at, created_at)
  where status in ('pending', 'uncertain');

-- Owner MTProto session storage: ciphertext only, name-scoped, runtime role accessor-only.
create or replace function app_private.create_owner_vault_secret(secret_value text, secret_description text)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, app_private, vault
as $function$
begin
  if secret_value is null or length(secret_value) < 1 or length(secret_value) > 16384
      or secret_description is null or length(secret_description) > 256 then
    raise exception using errcode = '22023', message = 'invalid owner secret input';
  end if;
  return vault.create_secret(secret_value, 'owner_mtproto_session', secret_description);
end
$function$;

create or replace function app_private.get_owner_vault_secret()
returns text
language sql
stable
security definer
set search_path = pg_catalog, app_private, vault
as $function$
  select secrets.decrypted_secret::text
  from app_private.owner_sessions as owner_session
  join vault.decrypted_secrets as secrets on secrets.id = owner_session.vault_secret_id
  where owner_session.singleton_id = 1 and owner_session.status = 'connected'
  limit 1
$function$;

create or replace function app_private.delete_owner_vault_secret(secret_id uuid)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog, app_private, vault
as $function$
declare
  was_deleted boolean := false;
begin
  if secret_id is null then return false; end if;
  delete from vault.secrets as secrets
  where secrets.id = secret_id
    and secrets.name = 'owner_mtproto_session'
    and not exists (
      select 1 from app_private.owner_sessions as owner_session
      where owner_session.vault_secret_id = secret_id
    )
  returning true into was_deleted;
  return coalesce(was_deleted, false);
end
$function$;

create or replace function app_private.set_owner_session_connected(
  owner_user_id bigint,
  secret_id uuid,
  connected_at timestamptz
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, app_private
as $function$
begin
  if owner_user_id is null or owner_user_id <= 0 or secret_id is null or connected_at is null then
    raise exception using errcode = '22023', message = 'invalid owner session input';
  end if;
  insert into app_private.owner_sessions
    (singleton_id, owner_user_id, vault_secret_id, status, connected_at, last_verified_at, updated_at)
  values (1, owner_user_id, secret_id, 'connected', connected_at, connected_at, connected_at)
  on conflict (singleton_id) do update set
    owner_user_id = excluded.owner_user_id,
    vault_secret_id = excluded.vault_secret_id,
    status = 'connected',
    connected_at = excluded.connected_at,
    last_verified_at = excluded.last_verified_at,
    updated_at = excluded.updated_at;
end
$function$;

create or replace function app_private.set_owner_session_disconnected(
  disconnected_at timestamptz,
  new_status text default 'disconnected'
)
returns void
language plpgsql
security definer
set search_path = pg_catalog, app_private, vault
as $function$
declare
  previous_secret uuid;
begin
  if disconnected_at is null
      or new_status not in ('disconnected', 'revoked', 'error') then
    raise exception using errcode = '22023', message = 'invalid owner session status input';
  end if;
  select vault_secret_id into previous_secret
  from app_private.owner_sessions where singleton_id = 1 for update;
  update app_private.owner_sessions
  set status = new_status,
      vault_secret_id = null,
      last_verified_at = disconnected_at,
      updated_at = disconnected_at
  where singleton_id = 1;
  if previous_secret is not null then
    delete from vault.secrets
    where id = previous_secret and name = 'owner_mtproto_session';
  end if;
end
$function$;

revoke all on function app_private.create_owner_vault_secret(text, text) from public, anon, authenticated, service_role;
revoke all on function app_private.get_owner_vault_secret() from public, anon, authenticated, service_role;
revoke all on function app_private.delete_owner_vault_secret(uuid) from public, anon, authenticated, service_role;
revoke all on function app_private.set_owner_session_connected(bigint, uuid, timestamptz) from public, anon, authenticated, service_role;
revoke all on function app_private.set_owner_session_disconnected(timestamptz, text) from public, anon, authenticated, service_role;
grant execute on function app_private.create_owner_vault_secret(text, text) to telegram_panel_runtime;
grant execute on function app_private.get_owner_vault_secret() to telegram_panel_runtime;
grant execute on function app_private.delete_owner_vault_secret(uuid) to telegram_panel_runtime;
grant execute on function app_private.set_owner_session_connected(bigint, uuid, timestamptz) to telegram_panel_runtime;
grant execute on function app_private.set_owner_session_disconnected(timestamptz, text) to telegram_panel_runtime;

alter table app_private.telegram_users enable row level security;
alter table app_private.telegram_admins enable row level security;
alter table app_private.user_rate_limits enable row level security;

revoke all on app_private.telegram_users from public, anon, authenticated;
revoke all on app_private.telegram_admins from public, anon, authenticated;
revoke all on app_private.user_rate_limits from public, anon, authenticated;
revoke all on all sequences in schema app_private from public, anon, authenticated;

grant select, insert, update, delete on
  app_private.telegram_users,
  app_private.telegram_admins,
  app_private.user_rate_limits
to service_role;
grant usage, select on all sequences in schema app_private to service_role;

grant select, insert, update, delete on
  app_private.telegram_users,
  app_private.telegram_admins,
  app_private.user_rate_limits
to telegram_panel_runtime;
grant usage, select on all sequences in schema app_private to telegram_panel_runtime;

create policy telegram_panel_runtime_access on app_private.telegram_users
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.telegram_admins
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.user_rate_limits
  for all to telegram_panel_runtime using (true) with check (true);

insert into app_private.schema_migrations (version, checksum)
values ('202612010003_flow', decode('__MIGRATION_SHA256__', 'hex'));
