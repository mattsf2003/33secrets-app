-- One lifetime allowance per customer or anonymous browser. Registration
-- attaches the guest's existing usage row, including any in-flight requests.
create table trial_usage (
  id uuid primary key default gen_random_uuid(),
  user_id text unique references "user"(id) on delete cascade,
  paid_until timestamptz,
  created_at timestamptz not null default now(),
  check (paid_until is null or user_id is not null)
);

create table guest_sessions (
  token_hash text primary key,
  usage_id uuid not null unique references trial_usage(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index guest_sessions_expiry on guest_sessions(expires_at);

-- Only request metadata is recorded. Successful metered rows are the usage
-- count, so retries, releases and transfers cannot drift from a second counter.
create table advisor_requests (
  usage_id uuid not null references trial_usage(id) on delete cascade,
  request_id uuid not null,
  attempt_id uuid not null default gen_random_uuid(),
  metered boolean not null,
  status text not null check (status in ('pending','succeeded','failed','expired')),
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  finished_at timestamptz,
  primary key (usage_id, request_id)
);
create index advisor_requests_usage on advisor_requests(usage_id, status, expires_at)
  where metered and status in ('pending','succeeded');
create index advisor_requests_pending on advisor_requests(usage_id, expires_at)
  where status = 'pending';

alter table guest_sessions enable row level security;
alter table trial_usage enable row level security;
alter table advisor_requests enable row level security;
revoke all on guest_sessions, trial_usage, advisor_requests from public;
do $$
declare api_role text;
begin
  for api_role in select rolname from pg_roles where rolname in ('anon','authenticated','service_role')
  loop
    execute format('revoke all on guest_sessions, trial_usage, advisor_requests from %I', api_role);
  end loop;
end $$;
