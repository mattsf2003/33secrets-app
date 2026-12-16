-- A plan points to the version offered for new subscriptions. Historical
-- Stripe price IDs stay available for renewals and webhook reconciliation.
create table subscription_plans (
  code text primary key check (code in ('monthly','annual')),
  enabled boolean not null default true,
  current_price_id text,
  revision integer not null default 0 check (revision >= 0),
  updated_at timestamptz,
  updated_by text references "user"(id) on delete set null
);

create table subscription_prices (
  stripe_price_id text primary key,
  plan_code text not null references subscription_plans(code),
  stripe_product_id text not null,
  livemode boolean not null,
  currency text not null check (currency = 'usd'),
  amount_cents integer not null check (amount_cents between 50 and 99999999),
  created_at timestamptz not null default now(),
  created_by text references "user"(id) on delete set null,
  archived_at timestamptz,
  unique (plan_code, stripe_price_id)
);
alter table subscription_plans add foreign key (code, current_price_id)
  references subscription_prices(plan_code, stripe_price_id);
insert into subscription_plans (code) values ('monthly'), ('annual');

alter table subscription_plans enable row level security;
alter table subscription_prices enable row level security;
revoke all on subscription_plans, subscription_prices from public;
do $$
declare api_role text;
begin
  for api_role in select rolname from pg_roles where rolname in ('anon','authenticated','service_role')
  loop
    execute format('revoke all on subscription_plans, subscription_prices from %I', api_role);
  end loop;
end $$;
