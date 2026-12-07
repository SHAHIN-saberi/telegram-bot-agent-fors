-- Owner-account forward destination: the single chat the logged-in Owner account
-- forwards approved anonymous messages to. It is deliberately NOT a destination
-- binding: the target is any dialog of that account (group, channel, private chat,
-- saved messages) and the bot does not have to know it, so there is no known_chats
-- row to reference.
-- Applied only through db/migrate.mjs with transaction, advisory lock and checksum.
-- Migrations 202612010001_core and 202612010002_runtime_role must already be applied.

create table app_private.owner_forward_destinations (
  singleton_id smallint primary key default 1 check (singleton_id = 1),
  peer_key text not null check (peer_key ~ '^(self|user|chat|channel):[1-9][0-9]{0,18}$'),
  chat_id bigint not null,
  chat_type text not null check (chat_type in ('self', 'private', 'group', 'supergroup', 'channel')),
  title text check (title is null or length(title) between 1 and 256),
  username text check (username is null or username ~ '^[A-Za-z0-9_]{4,32}$'),
  changed_by uuid not null references app_private.admin_accounts(id),
  verified_at timestamptz not null,
  updated_at timestamptz not null default now()
);

alter table app_private.owner_forward_destinations enable row level security;

revoke all on app_private.owner_forward_destinations from public, anon, authenticated;

grant select, insert, update, delete on app_private.owner_forward_destinations to service_role;
grant select, insert, update, delete on app_private.owner_forward_destinations to telegram_panel_runtime;

create policy telegram_panel_runtime_access on app_private.owner_forward_destinations
  for all to telegram_panel_runtime using (true) with check (true);

insert into app_private.schema_migrations (version, checksum)
values ('202612070001_owner_forward', decode('__MIGRATION_SHA256__', 'hex'));
