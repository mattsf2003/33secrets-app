import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  BillingCustomerError,
  resolveBillingCustomer,
} from "../src/lib/stripe-customers.server.ts";
import { productId } from "../src/lib/stripe-pricing.server.ts";
import { billingSummary } from "../src/lib/stripe-portal.server.ts";

for (const mode of ["sandbox", "live"])
  test(mode + " Stripe billing identities and private billing records", (t) =>
    billingTests(t, mode),
  );

async function billingTests(t, mode) {
  const live = mode === "live";
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`create table _migrations(name text primary key);
 create role anon; create role authenticated; create role service_role;
 alter default privileges in schema public grant all on tables to anon,authenticated,service_role;`);
  const dir = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    await db.exec(readFileSync(new URL(name, dir), "utf8"));
  const sql = {
    query: async (text, params) => (await db.query(text, params)).rows,
  };
  const query = sql.query;
  await db.exec(`insert into "user"(id,name,email,"emailVerified") select id,'Test',id||'@example.com',false
    from unnest(array['one','two','retry','old','ambiguous','mismatch']) as id;
    insert into trial_usage(user_id) values('one');
    insert into subscription_prices (stripe_price_id, plan_code, stripe_product_id,livemode,currency,amount_cents)
      values ('price_m','monthly','33secrets_unlimited',${live},'usd',9700);
    update subscription_plans set current_price_id='price_m' where code='monthly'`);
  const created = new Map();
  const attempts = [];
  let lost = false;
  const stripe = {
    prices: {
      retrieve: async (id) => ({ id, product: productId, livemode: live }),
    },
    customers: {
      create: async (params, { idempotencyKey: key }) => {
        attempts.push(key);
        if (!created.has(key))
          created.set(key, {
            ...params,
            id: "cus_" + created.size,
            livemode: live,
          });
        if (lost) throw Error("sensitive upstream details");
        return created.get(key);
      },
      retrieve: async (id) => [...created.values()].find((c) => c.id === id),
      search: async ({ query }) => ({
        has_more: false,
        data: [...created.values()].filter((c) =>
          query.includes(c.metadata.billing_id),
        ),
      }),
    },
  };
  const resolve = (id, purpose = "checkout") =>
    resolveBillingCustomer(
      sql,
      stripe,
      { id, role: "customer", email: "ignored@example.com" },
      purpose,
      mode,
    );

  await t.test(
    "Supabase roles cannot read or modify billing tables",
    async () => {
      const rows =
        await query(`select relname from pg_class c where relname in ('stripe_customers','subscriptions','stripe_events')
 and relrowsecurity and not exists (select from pg_roles r where rolname in ('anon','authenticated','service_role')
 and has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE'))`);
      assert.equal(rows.length, 3);
    },
  );
  await t.test(
    "missing users, portal visits and a mismatched catalog cannot create customers",
    async () => {
      await assert.rejects(resolve("unknown"), BillingCustomerError);
      await assert.rejects(resolve("one", "portal"), /No billing/);
      const retrieve = stripe.prices.retrieve;
      stripe.prices.retrieve = async (id) => ({
        id,
        product: productId,
        livemode: !live,
      });
      await assert.rejects(resolve("one"), /account does not match/);
      stripe.prices.retrieve = retrieve;
      assert.deepEqual(await query("select * from stripe_customers"), []);
      assert.equal(attempts.length, 0);
    },
  );
  await t.test(
    "simultaneous checkout attempts share an opaque key, each account gets its own customer",
    async () => {
      const ids = await Promise.all([resolve("one"), resolve("one")]);
      assert.equal(ids[0], ids[1]);
      assert.equal(new Set(attempts).size, 1);
      const customer = await stripe.customers.retrieve(ids[0]);
      assert.equal(customer.email, "one@example.com");
      assert.deepEqual(Object.keys(customer.metadata).sort(), [
        "app",
        "billing_id",
      ]);
      const count = attempts.length;
      assert.equal(await resolve("one", "portal"), ids[0]);
      assert.equal(await resolve("one"), ids[0]);
      assert.equal(attempts.length, count);
      assert.notEqual(await resolve("two"), ids[0]);
      assert.equal(created.size, 2);
      const [link] = await query(
        "select * from stripe_customers where user_id='one'",
      );
      assert.equal(link.billing_id, customer.metadata.billing_id);
      assert.equal(link.livemode, live);
      const opposite = live ? "sandbox" : "live";
      await assert.rejects(
        resolveBillingCustomer(
          sql,
          stripe,
          { id: "one" },
          "checkout",
          opposite,
        ),
        BillingCustomerError,
      );
      assert.equal((await billingSummary(sql, "one", opposite)).linked, false);
      assert.equal(link.pending_email, null);
      assert.ok(link.linked_at);
      await assert.rejects(
        query(
          "update stripe_customers set stripe_customer_id=$1 where user_id='two'",
          [ids[0]],
        ),
        { code: "23505" },
      );
    },
  );
  await t.test(
    "a lost response is retryable with identical customer parameters",
    async () => {
      lost = true;
      await assert.rejects(resolve("retry"), {
        message: "Billing is temporarily unavailable.",
      });
      const before = attempts.at(-1);
      assert.equal(created.get(before).email, "retry@example.com");
      await assert.rejects(resolve("retry", "portal"), /No billing/);
      lost = false;
      assert.equal(await resolve("retry"), created.get(before).id);
      assert.equal(attempts.at(-1), before);
      assert.equal(created.size, 3);
    },
  );
  await t.test(
    "old reservations recover only by unique metadata, never by email or a fresh create",
    async () => {
      lost = true;
      await assert.rejects(resolve("old"), BillingCustomerError);
      const key = attempts.at(-1);
      lost = false;
      await query(
        "insert into stripe_customers(user_id,pending_email,livemode) values('ambiguous','one@example.com',$1)",
        [live],
      );
      await query(
        "update stripe_customers set created_at=now()-interval '2 days' where stripe_customer_id is null",
      );
      const count = attempts.length;
      assert.equal(await resolve("old"), created.get(key).id);
      await assert.rejects(resolve("ambiguous"), /needs review/);
      const search = stripe.customers.search;
      stripe.customers.search = async () => ({
        data: [created.get(key), created.get(key)],
        has_more: false,
      });
      await assert.rejects(resolve("ambiguous"), /needs review/);
      stripe.customers.search = search;
      assert.equal(attempts.length, count);
    },
  );
  await t.test(
    "deleted, cross-mode and mismatched Stripe customers fail closed",
    async () => {
      const id = await resolve("mismatch");
      const original = stripe.customers.retrieve;
      const saved = await original(id);
      const count = attempts.length;
      for (const overrides of [
        { deleted: true },
        { livemode: !live },
        { id: "cus_other" },
        { metadata: { app: "other" } },
        { metadata: { ...saved.metadata, billing_id: "other" } },
      ]) {
        stripe.customers.retrieve = async () => ({ ...saved, ...overrides });
        await assert.rejects(resolve("mismatch"), /needs review/);
      }
      stripe.customers.retrieve = original;
      assert.equal(attempts.length, count);
    },
  );
  await t.test(
    "customer association and billing history alone never grant paid access",
    async () => {
      const id = await resolve("one");
      const insert = (customer, plan) =>
        query(
          `insert into subscriptions (stripe_subscription_id,stripe_customer_id,plan_code,stripe_price_id,status)
 values('sub_example',$1,$2,'price_m','active')`,
          [customer, plan],
        );
      await assert.rejects(insert("cus_missing", "monthly"), { code: "23503" });
      await assert.rejects(insert(id, "annual"), { code: "23503" });
      await insert(id, "monthly");
      const event = () =>
        query(
          "insert into stripe_events(stripe_event_id,event_type,livemode,stripe_created_at) values('evt_1','invoice.paid',$1,now())",
          [live],
        );
      await event();
      await assert.rejects(event(), { code: "23505" });
      assert.deepEqual(
        await query("select attempts,processed_at from stripe_events"),
        [{ attempts: 0, processed_at: null }],
      );
      assert.deepEqual(
        await query("select user_id,paid_until from trial_usage"),
        [{ user_id: "one", paid_until: null }],
      );
    },
  );
  await t.test(
    "portal summaries isolate accounts and retain access to invoices after cancellation",
    async () => {
      assert.equal((await billingSummary(sql, "unknown", mode)).linked, false);
      assert.equal(
        (await billingSummary(sql, "ambiguous", mode)).linked,
        false,
      );
      assert.equal((await billingSummary(sql, "two", mode)).plan, null);
      await query(
        "update subscriptions set current_period_end=to_timestamp(2000000000)",
      );
      assert.deepEqual(await billingSummary(sql, "one", mode), {
        live,
        linked: true,
        plan: "monthly",
        status: "active",
        endsAt: null,
        renewsAt: 2000000000,
        paidUntil: null,
      });
      await query(
        "update subscriptions set paid_until=to_timestamp(2000000000), cancel_at_period_end=true",
      );
      assert.equal(
        (await billingSummary(sql, "one", mode)).paidUntil,
        2000000000,
      );
      assert.equal((await billingSummary(sql, "one", mode)).endsAt, 2000000000);
      await query(
        "update subscriptions set cancel_at_period_end=false,cancel_at=to_timestamp(1900000000)",
      );
      assert.equal((await billingSummary(sql, "one", mode)).endsAt, 1900000000);
      await query("update subscriptions set status='canceled'");
      const summary = await billingSummary(sql, "one", mode);
      assert.equal(summary.linked, true);
      assert.equal(summary.status, "canceled");
    },
  );
}
