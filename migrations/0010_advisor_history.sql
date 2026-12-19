-- Private account data. The application connects as the table owner.
create table advisor_threads (
  user_id text not null references "user"(id) on delete cascade,
  id text not null,
  revision integer not null default 1 check (revision > 0),
  title text not null,
  pinned boolean not null,
  updated_at bigint not null,
  deleted boolean not null default false,
  primary key (user_id, id)
);

create table advisor_messages (
  user_id text not null,
  thread_id text not null,
  position integer not null check (position >= 0),
  message jsonb not null check (jsonb_typeof(message) = 'object'),
  primary key (user_id, thread_id, position),
  foreign key (user_id, thread_id) references advisor_threads on delete cascade
);

create table advisor_memory (
  user_id text primary key references "user"(id) on delete cascade,
  revision integer not null default 1 check (revision > 0),
  profile jsonb not null check (jsonb_typeof(profile) = 'object')
);

-- Unattached uploads expire after one day. A null payload means the bytes
-- live in private Storage under a random key, never a client-supplied path.
create table advisor_files (
  id uuid primary key,
  user_id text not null references "user"(id) on delete cascade,
  thread_id text,
  payload jsonb,
  uploaded_at timestamptz not null default now(),
  foreign key (user_id, thread_id) references advisor_threads on delete cascade
);
create index advisor_files_owner on advisor_files(user_id, thread_id);
create index advisor_pending_uploads on advisor_files(uploaded_at) where thread_id is null;

-- Transactional deletion queue also covers account deletion by cascade.
create table advisor_file_removals (id uuid primary key);
create function queue_advisor_file_removal() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  insert into advisor_file_removals values (old.id) on conflict do nothing;
  return old;
end $$;
create trigger advisor_file_removed after delete on advisor_files
  for each row when (old.payload is null) execute function queue_advisor_file_removal();

do $$
declare
  tbl text;
  api_role text;
begin
  foreach tbl in array array['advisor_threads','advisor_messages','advisor_memory','advisor_files','advisor_file_removals']
  loop
    execute format('alter table %I enable row level security', tbl);
    execute format('revoke all on %I from public', tbl);
    for api_role in select rolname from pg_roles where rolname in ('anon','authenticated','service_role')
    loop
      execute format('revoke all on %I from %I', tbl, api_role);
    end loop;
  end loop;
end $$;
