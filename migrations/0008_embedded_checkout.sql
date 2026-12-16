-- A reservation gives simultaneous tabs and retries the same Stripe request.
-- Never store a client secret, payment details or a customer's promo code here.
create table stripe_checkout_sessions (
  id uuid primary key default gen_random_uuid(),
  stripe_customer_id text not null references stripe_customers(stripe_customer_id),
  stripe_session_id text unique,
  stripe_price_id text not null references subscription_prices(stripe_price_id),
  promotion_id uuid references subscription_promotions(id),
  amount_cents integer not null check (amount_cents > 0),
  return_origin text not null,
  status text not null default 'creating' check (status in ('creating','open','complete','expired')),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '35 minutes',
  check (status not in ('open','complete') or stripe_session_id is not null)
);
create unique index stripe_checkout_one_open on stripe_checkout_sessions(stripe_customer_id)
  where status in ('creating','open');
alter table stripe_checkout_sessions enable row level security;
revoke all on stripe_checkout_sessions from public;
do $$
declare api_role text;
begin
  for api_role in select rolname from pg_roles where rolname in ('anon','authenticated','service_role')
  loop
    execute format('revoke all on stripe_checkout_sessions from %I', api_role);
  end loop;
end $$;
