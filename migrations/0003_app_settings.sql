-- A single row for application-wide settings. Until the first save, use the
-- existing installation's free-response default.
create table app_settings (
  id smallint primary key default 1 check (id = 1),
  free_response_cap integer check (free_response_cap >= 0),
  revision integer not null default 0 check (revision >= 0),
  updated_at timestamptz,
  updated_by text references "user" (id) on delete set null
);
insert into app_settings default values;

-- Only the application's server connection may access the table directly.
alter table app_settings enable row level security;
revoke all on app_settings from public;
do $$
declare
  api_role text;
begin
  for api_role in select rolname from pg_roles where rolname in ('anon', 'authenticated', 'service_role')
  loop
    execute format('revoke all on app_settings from %I', api_role);
  end loop;
end $$;
