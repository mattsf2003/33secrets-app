-- Reserve each offer before contacting Stripe. Only published rows can
-- influence the paywall. An early stop takes effect before Stripe cleanup.
create table subscription_promotions (
  id uuid primary key,
  name text not null check (char_length(name) between 1 and 40),
  code text check (code ~ '^[A-Z0-9][A-Z0-9-]{2,31}$'),
  scope text not null check (scope in ('monthly','annual','both')),
  kind text not null check (kind in ('percent','fixed')),
  value integer not null check (value between 1 and 99999999 and (kind <> 'percent' or value <= 99)),
  duration text not null check (duration in ('once','forever')),
  starts_at timestamptz not null,
  ends_at timestamptz not null check (ends_at > starts_at),
  status text not null default 'pending' check (status in ('pending','published','ending','ended')),
  stripe_coupon_id text unique,
  stripe_promotion_code_id text unique,
  created_by text references "user"(id) on delete set null,
  created_at timestamptz not null default now(),
  stopped_by text references "user"(id) on delete set null,
  stopped_at timestamptz,
  check (status <> 'published' or (stripe_coupon_id is not null
    and (code is null) = (stripe_promotion_code_id is null)))
);
create index promotion_window on subscription_promotions(ends_at,starts_at)
  where status = 'published';
create index promotion_code on subscription_promotions(code) where code is not null;
alter table subscription_promotions enable row level security;
revoke all on subscription_promotions from public;
do $$
declare api_role text;
begin
  for api_role in select rolname from pg_roles where rolname in ('anon','authenticated','service_role')
  loop
    execute format('revoke all on subscription_promotions from %I', api_role);
  end loop;
end $$;
