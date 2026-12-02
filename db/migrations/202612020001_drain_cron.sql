-- One-minute outbox drain through Supabase pg_cron + pg_net. Vercel Hobby allows only one
-- cron run per day, so the every-minute trigger lives in the database instead.
-- Applied only through db/migrate.mjs with transaction, advisory lock and checksum.
-- Migrations 202612010001_core, 202612010002_runtime_role and 202612010003_flow must already
-- be applied.
--
-- Prerequisite: enable the pg_cron and pg_net extensions in the Supabase dashboard
-- (Database > Extensions). db/migrate.mjs refuses to apply this file without them.
--
-- The bearer token is never part of this file. After the migration, run the following as the
-- migration role (postgres) in the Supabase SQL editor:
--   select app_private.set_drain_cron_secret('<CRON_SECRET from Vercel>');
--   select app_private.schedule_drain_cron('https://<panel-host>/api/cron/drain');
-- The scheduled command reads the secret from Vault at execution time, so rotating the token
-- only needs set_drain_cron_secret() again. Remove the job with:
--   select cron.unschedule('telegram-outbox-drain');

-- Store or rotate the CRON_SECRET copy. Exactly one Vault secret with this name is kept.
create or replace function app_private.set_drain_cron_secret(secret_value text)
returns uuid
language plpgsql
security definer
set search_path = pg_catalog, app_private, vault
as $function$
declare
  previous_id uuid;
  new_id uuid;
begin
  if secret_value is null or length(secret_value) < 16 or length(secret_value) > 256
      or secret_value ~ '[[:cntrl:]]' then
    raise exception using errcode = '22023', message = 'invalid drain cron secret input';
  end if;
  select secrets.id into previous_id
  from vault.secrets as secrets
  where secrets.name = 'telegram_drain_cron_secret';
  if previous_id is not null then
    delete from vault.secrets as secrets where secrets.id = previous_id;
  end if;
  new_id := vault.create_secret(
    secret_value,
    'telegram_drain_cron_secret',
    'Bearer token for POST /api/cron/drain'
  );
  return new_id;
end
$function$;

-- Read the stored token. Only the owner (the role that runs the migration and the cron job)
-- may execute this; the application runtime never needs it.
create or replace function app_private.get_drain_cron_secret()
returns text
language sql
stable
security definer
set search_path = pg_catalog, app_private, vault
as $function$
  select secrets.decrypted_secret::text
  from vault.decrypted_secrets as secrets
  where secrets.name = 'telegram_drain_cron_secret'
  limit 1
$function$;

-- Create or replace the every-minute job. The token stays in Vault and the URL is the only
-- value written into cron.job. Re-running this function updates the existing job in place.
create or replace function app_private.schedule_drain_cron(endpoint_url text)
returns bigint
language plpgsql
security definer
set search_path = pg_catalog, app_private, vault
as $function$
declare
  job_id bigint;
begin
  if endpoint_url is null or length(endpoint_url) > 256
      or endpoint_url !~ '^https://[^[:space:]]+/api/cron/drain$' then
    raise exception using errcode = '22023', message = 'invalid drain endpoint url';
  end if;
  if app_private.get_drain_cron_secret() is null then
    raise exception using errcode = '22023', message = 'drain cron secret is not stored';
  end if;
  if to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then
    raise exception using errcode = '42883', message = 'pg_net http_post is not available';
  end if;
  job_id := cron.schedule(
    'telegram-outbox-drain',
    '* * * * *',
    format(
      'select net.http_post(url := %L, headers := jsonb_build_object(''Authorization'', ''Bearer '' || app_private.get_drain_cron_secret(), ''Content-Type'', ''application/json''), body := ''{}''::jsonb, timeout_milliseconds := 55000)',
      endpoint_url
    )
  );
  return job_id;
end
$function$;

-- The cron job runs as the migration role; no application role may read the token or schedule.
revoke all on function app_private.set_drain_cron_secret(text)
  from public, anon, authenticated, service_role, telegram_panel_runtime;
revoke all on function app_private.get_drain_cron_secret()
  from public, anon, authenticated, service_role, telegram_panel_runtime;
revoke all on function app_private.schedule_drain_cron(text)
  from public, anon, authenticated, service_role, telegram_panel_runtime;

insert into app_private.schema_migrations (version, checksum)
values ('202612020001_drain_cron', decode('__MIGRATION_SHA256__', 'hex'));
