-- Create a least-privilege direct-database identity for the server runtime.
-- The password is injected through a transaction-local custom GUC by db/migrate.mjs;
-- it is never stored in the migration source or printed to logs.
do $migration$
declare
  runtime_password text := current_setting('app.telegram_panel_runtime_password', true);
begin
  if runtime_password is null or length(runtime_password) < 32 or length(runtime_password) > 256 then
    raise exception using errcode = '22023', message = 'runtime database password is missing or invalid';
  end if;
  if exists (select 1 from pg_catalog.pg_roles where rolname = 'telegram_panel_runtime') then
    raise exception using errcode = '42710', message = 'runtime database role already exists outside migration history';
  end if;
  execute format(
    'create role telegram_panel_runtime login password %L nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls',
    runtime_password
  );
end
$migration$;

-- The application does not need to read or mutate its own migration ledger at runtime.
grant usage on schema app_private to telegram_panel_runtime;
grant select, insert, update, delete on
  app_private.admin_accounts,
  app_private.auth_rate_limits,
  app_private.webauthn_credentials,
  app_private.webauthn_challenges,
  app_private.admin_sessions,
  app_private.telegram_updates,
  app_private.known_chats,
  app_private.bot_integrations,
  app_private.owner_sessions,
  app_private.destination_bindings,
  app_private.submissions,
  app_private.outbox_jobs,
  app_private.audit_events
to telegram_panel_runtime;
grant usage, select on all sequences in schema app_private to telegram_panel_runtime;

-- Explicit per-role RLS policies: this login is not a table owner and does not bypass RLS.
create policy telegram_panel_runtime_access on app_private.admin_accounts
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.auth_rate_limits
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.webauthn_credentials
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.webauthn_challenges
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.admin_sessions
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.telegram_updates
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.known_chats
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.bot_integrations
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.owner_sessions
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.destination_bindings
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.submissions
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.outbox_jobs
  for all to telegram_panel_runtime using (true) with check (true);
create policy telegram_panel_runtime_access on app_private.audit_events
  for all to telegram_panel_runtime using (true) with check (true);

-- Vault itself is not exposed to the runtime role. SECURITY DEFINER functions provide
-- narrowly scoped create/read/delete access for this one integration only.
create or replace function app_private.create_bot_vault_secret(secret_value text, secret_description text)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, app_private, vault
as $function$
begin
  if secret_value is null or length(secret_value) < 1 or length(secret_value) > 16384
      or secret_description is null or length(secret_description) > 256 then
    raise exception using errcode = '22023', message = 'invalid bot secret input';
  end if;
  return vault.create_secret(secret_value, 'telegram_bot_token', secret_description);
end
$function$;

create or replace function app_private.get_active_bot_vault_secret()
returns text
language sql
stable
security definer
set search_path = pg_catalog, app_private, vault
as $function$
  select secrets.decrypted_secret::text
  from app_private.bot_integrations as integration
  join vault.decrypted_secrets as secrets on secrets.id = integration.vault_secret_id
  where integration.singleton_id = 1 and integration.status = 'active'
  limit 1
$function$;

create or replace function app_private.delete_unreferenced_bot_vault_secret(secret_id uuid)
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
    and secrets.name = 'telegram_bot_token'
    and not exists (
      select 1 from app_private.bot_integrations as integration
      where integration.vault_secret_id = secret_id
    )
    and not exists (
      select 1 from app_private.owner_sessions as owner_session
      where owner_session.vault_secret_id = secret_id
    )
  returning true into was_deleted;
  return coalesce(was_deleted, false);
end
$function$;

revoke all on function app_private.create_bot_vault_secret(text, text) from public, anon, authenticated, service_role;
revoke all on function app_private.get_active_bot_vault_secret() from public, anon, authenticated, service_role;
revoke all on function app_private.delete_unreferenced_bot_vault_secret(uuid) from public, anon, authenticated, service_role;
grant execute on function app_private.create_bot_vault_secret(text, text) to telegram_panel_runtime;
grant execute on function app_private.get_active_bot_vault_secret() to telegram_panel_runtime;
grant execute on function app_private.delete_unreferenced_bot_vault_secret(uuid) to telegram_panel_runtime;

insert into app_private.schema_migrations (version, checksum)
values ('202612010002_runtime_role', decode('__MIGRATION_SHA256__', 'hex'));
