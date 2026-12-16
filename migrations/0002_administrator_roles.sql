-- Existing and newly registered Better Auth accounts start as customers.
-- The user table already has RLS and no Data API grants (0001).
alter table "user" add column role text not null default 'customer'
  constraint advisor_user_role check (role in ('customer', 'admin'));

create index advisor_admin_ids on "user" (id) where role = 'admin';
