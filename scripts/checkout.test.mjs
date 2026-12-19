import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  checkAccount,
  checkoutOffer,
  checkoutRequest,
  checkoutStatus,
  startCheckout,
} from "../src/lib/checkout.server.ts";
import { getQuote } from "../src/lib/promotions.server.ts";
import { displayedTerms } from "../src/lib/checkout.ts";

for (const mode of ["sandbox", "live"])
  test(mode + " embedded checkout", (t) => checkoutTests(t, mode));

async function checkoutTests(t, mode) {
  const live = mode === "live";
  const prefix = live ? "cs_live_" : "cs_test_";
  const db = new PGlite();
  t.after(() => db.close());
  const dir = new URL("../migrations/", import.meta.url);
  await db.exec(`create table _migrations(name text primary key);
 create role anon; create role authenticated; create role service_role;
 alter default privileges in schema public grant all on tables to anon,authenticated,service_role;`);
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort())
    await db.exec(readFileSync(new URL(name, dir), "utf8"));
  await db.exec(`insert into "user"(id,name,email,"emailVerified",role) values ('buyer','Buyer','buyer@example.com',false,'customer'),('other','Other','other@example.com',false,'admin');
 insert into stripe_customers(user_id,stripe_customer_id,linked_at,livemode) values('buyer','cus_buyer',now(),${live});
 insert into trial_usage(user_id) values ('buyer');
 insert into subscription_prices(stripe_price_id,plan_code,amount_cents,livemode,currency,stripe_product_id) values ('price_monthly','monthly',9700,${live},'usd','33secrets_unlimited'),('price_annual','annual',91200,${live},'usd','33secrets_unlimited');
 update subscription_plans set current_price_id='price_'||code,updated_at=now(),revision=1;`);
  const sql = {
    query: async (text, params) => (await db.query(text, params)).rows,
  };
  const origin = "http://localhost:8080";
  const sessions = new Map();
  const created = new Map();
  const requests = [];
  const subscriptions = [];
  let lost = false;
  const stripe = {
    subscriptions: { list: () => subscriptions },
    checkout: {
      sessions: {
        retrieve: async (id) => sessions.get(id),
        expire: async (id) =>
          Object.assign(sessions.get(id), { status: "expired" }),
        create: async (p, { idempotencyKey: key }) => {
          requests.push(p);
          if (!created.has(key)) {
            const id = prefix + sessions.size;
            const amount =
              p.line_items[0].price === "price_monthly" ? 9700 : 91200;
            const row = {
              ...p,
              id,
              livemode: live,
              currency: "usd",
              status: "open",
              payment_status: "unpaid",
              client_secret: "temporary",
              amount_total: p.discounts?.[0]?.promotion_code
                ? 6700
                : p.discounts?.[0]?.coupon
                  ? amount * 0.8
                  : amount,
            };
            sessions.set(id, row);
            created.set(key, id);
          }
          if (lost) throw Error("network");
          return sessions.get(created.get(key));
        },
      },
    },
  };
  const input = async (plan = "monthly", code = null) => ({
    action: "start",
    plan,
    code,
    terms: displayedTerms({ ...(await getQuote(sql, code)), live }, plan),
  });
  const start = (data) =>
    startCheckout(sql, stripe, "cus_buyer", data, origin, mode);
  const status = (id, user = "buyer") =>
    checkoutStatus(sql, stripe, user, id, mode);
  await t.test(
    "restricted table, strict inputs, stale rates, hidden plans and paid accounts",
    async () => {
      const rows = await sql.query(
        `select relname from pg_class c where relname='stripe_checkout_sessions' and relrowsecurity and not exists (select from pg_roles r where rolname in ('anon','authenticated','service_role') and has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE'))`,
      );
      assert.equal(rows.length, 1);
      const request = await input();
      for (const tamper of [
        { amount: 100 },
        { stripePriceId: "x" },
        { customerId: "x" },
        { mode },
        { live },
        { plan: "other" },
      ])
        assert.equal(
          checkoutRequest.safeParse({ ...request, ...tamper }).success,
          false,
        );
      await assert.rejects(
        start({ ...request, terms: "old" }),
        /offer has changed/,
      );
      await assert.rejects(
        start({ ...request, code: "UNKNOWN" }),
        /offer has changed/,
      );
      await db.exec(
        "update subscription_plans set enabled=false where code='monthly'",
      );
      await assert.rejects(
        checkoutOffer(sql, request, mode),
        /offer has changed/,
      );
      await db.exec(
        "update subscription_plans set enabled=true; update trial_usage set paid_until=now()+interval '1 day'",
      );
      await assert.rejects(checkAccount(sql, "buyer"), /already/);
      await assert.rejects(checkAccount(sql, "other"), /already/);
      await db.exec("update trial_usage set paid_until=null");
      await checkAccount(sql, "buyer");
      assert.equal(requests.length, 0);
    },
  );
  await t.test(
    "interrupted and simultaneous starts reuse one customer-bound session",
    async () => {
      const request = await input();
      lost = true;
      await assert.rejects(start(request), /network/);
      lost = false;
      const [first, second] = await Promise.all([
        start(request),
        start(request),
      ]);
      assert.equal(first, second);
      assert.equal(await start(request), first);
      assert.equal(sessions.size, 1);
      assert.deepEqual(requests[0], requests[1]);
      assert.equal(requests[0].ui_mode, "embedded_page");
      assert.deepEqual(requests[0].branding_settings, {
        background_color: "#141418",
        button_color: "#d4af37",
        border_style: "rounded",
        font_family: "inter",
      });
      assert.equal(
        requests[0].return_url,
        origin + "/checkout?session_id={CHECKOUT_SESSION_ID}",
      );
      assert.equal(requests[0].redirect_on_completion, "if_required");
      assert.equal(requests[0].allow_promotion_codes, undefined);
      assert.equal((await status(first)).clientSecret, "temporary");
      await assert.rejects(status(first, "other"), /unavailable/);
      assert.equal((await status(first)).live, live);
      assert.equal(
        checkoutRequest.safeParse({ action: "status", sessionId: first })
          .success,
        true,
      );
      const opposite = live ? "sandbox" : "live";
      await assert.rejects(
        checkoutStatus(sql, stripe, "buyer", first, opposite),
        /unavailable/,
      );
      await assert.rejects(checkoutOffer(sql, request, opposite), /changed/);
      await assert.rejects(
        start({
          ...request,
          terms: displayedTerms(
            { ...(await getQuote(sql, null)), live: !live },
            "monthly",
          ),
        }),
        /changed/,
      );
      const original = sessions.get(first);
      original.livemode = !live;
      await assert.rejects(status(first), /unavailable/);
      original.livemode = live;
      original.amount_total = 12;
      await assert.rejects(status(first), /unavailable/);
      original.amount_total = 9700;
    },
  );
  await t.test(
    "switching plans expires prior forms, revalidates codes and sends the single best discount",
    async () => {
      await db.exec(`insert into subscription_promotions(id,name,code,scope,kind,value,duration,starts_at,ends_at,status,stripe_coupon_id,stripe_promotion_code_id)
 values (gen_random_uuid(),'Sale',null,'both','percent',20,'once',now()-interval '1 day',now()+interval '1 day','published','sale',null),
 (gen_random_uuid(),'Member','MEMBER','monthly','fixed',3000,'forever',now()-interval '1 day',now()+interval '1 day','published','deal','promo_member')`);
      const annual = await start(await input("annual"));
      assert.equal((await status(prefix + "0")).status, "expired");
      assert.equal((await status(prefix + "0")).clientSecret, undefined);
      assert.deepEqual(requests.at(-1).discounts, [{ coupon: "sale" }]);
      assert.equal((await status(annual)).renewal, 91200);
      assert.equal((await status(annual)).amount, 72960);
      const monthly = await input("monthly", "MEMBER");
      await assert.rejects(start(await input("annual", "MEMBER")), /changed/);
      const id = await start(monthly);
      assert.equal((await status(annual)).status, "expired");
      assert.deepEqual(requests.at(-1).discounts, [
        { promotion_code: "promo_member" },
      ]);
      assert.equal((await status(id)).renewal, 6700);
      assert.ok(requests.at(-1).subscription_data.metadata.promotion_id);
      await db.exec("update subscription_promotions set status='ended'");
      await assert.rejects(start(monthly), /changed/);
    },
  );
  await t.test(
    "Stripe payment alone does not change access, duplicate subscriptions blocked",
    async () => {
      const id = await start(await input());
      const row = sessions.get(id);
      row.status = "complete";
      const processing = await status(id);
      assert.equal(processing.paid, false);
      assert.equal(processing.paymentFailed, false);
      row.payment_status = "paid";
      const result = await status(id);
      assert.equal(result.clientSecret, undefined);
      assert.equal(result.paid, true);
      assert.equal(result.membership, "pending");
      subscriptions.push({ status: "active", livemode: live });
      await assert.rejects(start(await input()), /already/);
      assert.deepEqual(
        await sql.query(
          "select id from stripe_checkout_sessions where status in ('creating','open')",
        ),
        [],
      );
      assert.deepEqual(await sql.query("select paid_until from trial_usage"), [
        { paid_until: null },
      ]);
      assert.equal((await sql.query("select * from subscriptions")).length, 0);
    },
  );
  await t.test(
    "only processed failures for this unpaid session and mode report a failed payment",
    async () => {
      const row = [...sessions.values()].at(-1);
      assert.equal(row.status, "complete");
      row.payment_status = "unpaid";
      await sql.query(
        `insert into stripe_events(stripe_event_id,event_type,object_id,livemode,stripe_created_at,processed_at)
      values('evt_failed','checkout.session.async_payment_failed',$1,$2,now(),null),
      ('evt_other','checkout.session.async_payment_failed','cs_other',$2,now(),now()),
      ('evt_wrongmode','checkout.session.async_payment_failed',$1,not $2,now(),now())`,
        [row.id, live],
      );
      assert.equal((await status(row.id)).paymentFailed, false);
      await db.exec(
        "update stripe_events set processed_at=now() where stripe_event_id='evt_failed'",
      );
      assert.equal((await status(row.id)).paymentFailed, true);
      row.payment_status = "paid";
      assert.equal((await status(row.id)).paymentFailed, false);
    },
  );
  await t.test(
    "canceled subscriptions can restart and failed reservations expire",
    async () => {
      subscriptions[0].status = "canceled";
      const request = await input();
      const create = stripe.checkout.sessions.create;
      stripe.checkout.sessions.create = async () => {
        throw Object.assign(new Error("stripe rejected request"), {
          type: "StripeInvalidRequestError",
        });
      };
      await assert.rejects(start(request), /stripe rejected/);
      stripe.checkout.sessions.create = create;
      lost = true;
      await assert.rejects(start(request), /network/);
      lost = false;
      await db.exec(
        "update stripe_checkout_sessions set expires_at=now() where status='creating'",
      );
      const next = await start(await input("annual"));
      assert.equal((await status(next)).amount, 91200);
      assert.equal(
        (
          await sql.query(
            "select id from stripe_checkout_sessions where status in ('creating','open')",
          )
        ).length,
        1,
      );
    },
  );
}
