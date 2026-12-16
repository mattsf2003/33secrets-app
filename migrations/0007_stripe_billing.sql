-- Each database is paired with one Stripe environment. Reserve a stable
-- creation key before contacting Stripe so interrupted requests can resume.
create table stripe_customers (
  user_id text primary key references "user"(id) on delete restrict,
  billing_id uuid not null unique default gen_random_uuid(),
  stripe_customer_id text unique check (stripe_customer_id like 'cus\_%'),
  livemode boolean not null default false,
  pending_email text,
  created_at timestamptz not null default now(),
  linked_at timestamptz,
  check ((stripe_customer_id is null and linked_at is null and pending_email is not null)
      or (stripe_customer_id is not null and linked_at is not null and pending_email is null))
);

-- Resolve the owner via stripe_customers, the original USD rate via the
-- immutable price row, and any discount terms via subscription_promotions.
create table subscriptions (
  stripe_subscription_id text primary key check (stripe_subscription_id like 'sub\_%'),
  stripe_customer_id text not null references stripe_customers(stripe_customer_id),
  plan_code text not null,
  stripe_price_id text not null,
  promotion_id uuid references subscription_promotions(id),
  status text not null check (status in (
    'incomplete','incomplete_expired','trialing','active','past_due','unpaid','canceled','paused'
  )),
  current_period_start timestamptz,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  cancel_at timestamptz,
  canceled_at timestamptz,
  ended_at timestamptz,
  latest_invoice_id text,
  latest_amount_paid_cents bigint check (latest_amount_paid_cents >= 0),
  latest_discount_cents bigint check (latest_discount_cents >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (plan_code, stripe_price_id)
    references subscription_prices(plan_code, stripe_price_id),
  check (current_period_start < current_period_end)
);
create index subscriptions_customer on subscriptions(stripe_customer_id, status);

-- Store delivery metadata, never raw Stripe payloads. Receipt alone does
-- not mean an event was processed. Failed deliveries must remain retryable.
create table stripe_events (
  stripe_event_id text primary key check (stripe_event_id like 'evt\_%'),
  event_type text not null,
  livemode boolean not null,
  stripe_created_at timestamptz not null,
  object_id text,
  received_at timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0),
  processed_at timestamptz,
  last_error_code text,
  check (processed_at is null or last_error_code is null)
);
create index stripe_events_pending on stripe_events(received_at) where processed_at is null;

alter table stripe_customers enable row level security;
alter table subscriptions enable row level security;
alter table stripe_events enable row level security;
revoke all on stripe_customers, subscriptions, stripe_events from public;
do $$
declare api_role text;
begin
  for api_role in select rolname from pg_roles where rolname in ('anon','authenticated','service_role')
  loop
    execute format('revoke all on stripe_customers, subscriptions, stripe_events from %I', api_role);
  end loop;
end $$;
