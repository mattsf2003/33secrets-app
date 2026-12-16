-- Reject stale Stripe reads without holding a connection during network calls.
alter table stripe_customers add column sync_revision bigint not null default 0;

-- A billing period can advance before the renewal invoice is paid.
-- Keep each subscription's verified coverage separate from its billing dates.
alter table subscriptions add column paid_until timestamptz;
