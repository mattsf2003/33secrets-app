import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import Stripe from "stripe";
import { handleWebhook } from "../src/lib/stripe-webhook.server.ts";
import { trialStatus } from "../src/lib/trial.server.ts";

const secret = "whsec_unit_test";
const config = { mode: "sandbox", webhookSecret: secret };
const webhooks = new Stripe("sk_test_unit").webhooks;
const now = Math.floor(Date.now() / 1000);
function event(type, object, name) {
  return {
    id: "evt_" + name,
    type,
    created: now,
    livemode: false,
    object: "event",
    data: { object },
  };
}
function request(body, timestamp = now) {
  const payload = JSON.stringify(body);
  return new Request("https://example.com/api/billing/webhook", {
    method: "POST",
    body: payload,
    headers: {
      "stripe-signature": webhooks.generateTestHeaderString({
        payload,
        secret,
        timestamp,
      }),
    },
  });
}
const invoiceEvent = (name, type = "invoice.paid") =>
  event(
    type,
    {
      object: "invoice",
      id: "in_test",
      customer: "cus_test",
      parent: { subscription_details: { subscription: "sub_test" } },
    },
    name,
  );

test("signatures cover the raw payload, timestamp and sandbox boundary", async () => {
  const send = (req) =>
    handleWebhook(req, config, () => assert.fail("unexpected database call"));
  const body = invoiceEvent("first");
  const valid = request(body);
  const modified = new Request(valid.url, {
    method: "POST",
    headers: valid.headers,
    body: JSON.stringify(body) + " ",
  });
  for (const req of [
    new Request(valid.url),
    modified,
    request(body, now - 400),
    request({ ...body, livemode: true }),
    request({
      ...body,
      data: { object: { ...body.data.object, livemode: true } },
    }),
  ])
    assert.equal((await send(req)).status, 400);
  assert.equal(
    (await send(request({ ...body, type: "customer.updated" }))).status,
    200,
  );
});

test("signed events cannot cross modes or bypass endpoint secrets", async () => {
  const connect = () =>
    assert.fail("invalid events must not open a database or Stripe client");
  const testEvent = invoiceEvent("mode");
  const live = { ...config, mode: "live" };
  assert.equal(
    (await handleWebhook(request(testEvent), live, connect)).status,
    400,
  );
  assert.equal(
    (
      await handleWebhook(
        request(testEvent),
        { ...config, webhookSecret: "whsec_different" },
        connect,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await handleWebhook(
        request({ ...testEvent, livemode: undefined }),
        config,
        connect,
      )
    ).status,
    400,
  );
  const liveEvent = { ...testEvent, livemode: true };
  assert.equal(
    (await handleWebhook(request(liveEvent), config, connect)).status,
    400,
  );
  assert.equal(
    (
      await handleWebhook(
        request({
          ...liveEvent,
          data: { object: { ...testEvent.data.object, livemode: false } },
        }),
        live,
        connect,
      )
    ).status,
    400,
  );
});

test("a valid sandbox signature cannot write to a mismatched catalog", async () => {
  const query = async (text) => {
    assert.match(text, /FROM subscription_prices/);
    return [{ matches: false }];
  };
  await assert.rejects(
    handleWebhook(request(invoiceEvent("mismatch")), config, async () => ({
      sql: { query },
    })),
    /catalog mismatch/,
  );
});

for (const mode of ["sandbox", "live"])
  test(mode + " billing synchronization", (t) => webhookTests(t, mode));

async function webhookTests(t, mode) {
  const live = mode === "live";
  const sessionId = live ? "cs_live_123" : "cs_test_123";
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(
    "create table _migrations(name text primary key); create role anon; create role authenticated; create role service_role;",
  );
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort())
    await pg.exec(readFileSync(new URL(file, dir), "utf8"));
  await pg.exec(`
    insert into "user"(id,name,email,"emailVerified") values('buyer','Buyer','buyer@example.com',false),('other','Other','other@example.com',false);
    insert into trial_usage(user_id) values ('buyer'),('other');
    insert into advisor_requests(usage_id,request_id,metered,status,expires_at)
    select id,gen_random_uuid(),true,'succeeded',now() from trial_usage where user_id='buyer';
    insert into stripe_customers(user_id,stripe_customer_id,linked_at,livemode) values('buyer','cus_test',now(),${live}),('other','cus_other',now(),${live});
    insert into subscription_prices(stripe_price_id,plan_code,amount_cents,livemode,currency,stripe_product_id,archived_at)
      values ('price_old','monthly',9700,${live},'usd','33secrets_unlimited',now());
    insert into subscription_promotions(id,name,scope,kind,value,duration,starts_at,ends_at,status,stripe_coupon_id)
      values (gen_random_uuid(),'Test sale','monthly','fixed',2000,'once',now()-interval '2 days',now()-interval '1 day','ended','coupon_test');
    insert into stripe_checkout_sessions(stripe_customer_id,stripe_session_id,stripe_price_id,promotion_id,amount_cents,return_origin,status)
      select 'cus_test','${sessionId}','price_old',id,7700,'https://example.com','open' from subscription_promotions;`);
  const sqlFor = (client) => {
    const query = async (text, values) =>
      (await client.query(text, values)).rows;
    const sql = (strings, ...params) =>
      query(
        strings.reduce((s, part, i) => s + "$" + i + part),
        params,
      );
    sql.query = query;
    return sql;
  };
  const sql = sqlFor(pg);
  const db = {
    sql,
    transaction: (fn) => pg.transaction((tx) => fn(sqlFor(tx))),
  };
  const one = async (text) => (await sql.query(text))[0];
  const attempt = await one("select * from stripe_checkout_sessions");
  const item = {
    id: "si_1",
    quantity: 1,
    current_period_start: now - 90,
    current_period_end: now + 3600,
    price: {
      id: "price_old",
      currency: "usd",
      livemode: live,
      unit_amount: 9700,
      product: "33secrets_unlimited",
    },
  };
  const line = {
    parent: {
      subscription_item_details: {
        subscription_item: item.id,
        proration: false,
      },
    },
    pricing: { price_details: { price: item.price.id } },
    period: { start: item.current_period_start, end: item.current_period_end },
  };
  const invoice = {
    id: "in_test",
    customer: "cus_test",
    parent: { subscription_details: { subscription: "sub_test" } },
    lines: { data: [line] },
    livemode: live,
    status: "paid",
    amount_remaining: 0,
    amount_paid: 7700,
    total: 7700,
    billing_reason: "subscription_create",
    currency: "usd",
    total_discount_amounts: [{ amount: 2000 }],
  };
  const sub = {
    id: "sub_test",
    object: "subscription",
    customer: "cus_test",
    livemode: live,
    status: "active",
    cancel_at_period_end: false,
    cancel_at: null,
    canceled_at: null,
    ended_at: null,
    items: { data: [item], has_more: false },
    latest_invoice: invoice,
    metadata: {
      app: "33secrets",
      price_id: "price_old",
      plan: "monthly",
      attempt_id: attempt.id,
      promotion_id: attempt.promotion_id,
    },
  };
  const checkout = {
    id: sessionId,
    object: "checkout.session",
    customer: "cus_test",
    subscription: "sub_test",
    mode: "subscription",
    status: "complete",
    client_reference_id: attempt.id,
    livemode: live,
    amount_total: 7700,
    currency: "usd",
  };
  let reads = 0;
  const retrieve = async () => {
    reads++;
    return structuredClone(sub);
  };
  const stripe = {
    webhooks,
    subscriptions: { retrieve },
    checkout: { sessions: { retrieve: async () => checkout } },
  };
  const send = async (body) =>
    assert.equal(
      (
        await handleWebhook(
          request({ ...body, livemode: live }),
          { ...config, mode },
          async () => ({
            ...db,
            stripe,
          }),
        )
      ).status,
      200,
    );
  const usage = (userId = "buyer") => trialStatus(sql, { userId });
  const record = () => one("select * from subscriptions");
  const update = (name) =>
    send(event("customer.subscription.updated", sub, name));
  await t.test(
    "a customer from the opposite mode cannot be reconciled",
    async () => {
      await sql.query(
        "UPDATE stripe_customers SET livemode=$1 where user_id='buyer'",
        [!live],
      );
      await assert.rejects(send(invoiceEvent("crossCustomer")));
      assert.equal(reads, 0);
      assert.equal((await usage()).access, "trial");
      await sql.query(
        "UPDATE stripe_customers SET livemode=$1 where user_id='buyer'",
        [live],
      );
    },
  );
  await t.test(
    "foreign customers and unrelated invoices are ignored",
    async () => {
      await send(
        event(
          "customer.subscription.created",
          { ...sub, customer: "cus_unknown" },
          "unknown",
        ),
      );
      await send(
        event(
          "invoice.paid",
          { id: "in_other", object: "invoice", customer: "cus_test" },
          "other",
        ),
      );
      assert.equal(reads, 0);
      assert.equal(await record(), undefined);
    },
  );
  await t.test(
    "ownership, amount and item mismatch cannot grant access",
    async () => {
      for (const [obj, key, value] of [
        [checkout, "customer", "cus_other"],
        [invoice, "total", 12],
        [line.period, "end", now + 5],
        [item.price, "product", "foreign"],
        [sub, "livemode", !live],
        [item.price, "livemode", !live],
        [checkout, "livemode", !live],
        [invoice, "livemode", !live],
        [checkout, "id", "cs_test_other"],
      ]) {
        const old = obj[key];
        obj[key] = value;
        await assert.rejects(send(invoiceEvent("retry")));
        obj[key] = old;
      }
      assert.equal((await usage()).access, "trial");
      assert.equal(await record(), undefined);
      const row = await one(
        "select * from stripe_events where stripe_event_id='evt_retry'",
      );
      assert.equal(row.last_error_code, "billing_mismatch");
      assert.equal(row.processed_at, null);
    },
  );
  await t.test(
    "lost connection rolls back all writes, leaves receipt retryable",
    async () => {
      const transaction = db.transaction;
      db.transaction = (fn) =>
        transaction(async (tx) => {
          await fn(tx);
          throw Error("sensitive failure");
        });
      await assert.rejects(send(invoiceEvent("retry")));
      db.transaction = transaction;
      assert.equal(await record(), undefined);
      assert.equal((await usage()).access, "trial");
      assert.equal(
        (
          await one(
            "select last_error_code from stripe_events where stripe_event_id='evt_retry'",
          )
        ).last_error_code,
        "sync_failed",
      );
    },
  );
  await t.test(
    "invoice before checkout, discounted historical price, duplicates and account isolation",
    async () => {
      const e = invoiceEvent("retry");
      await send(e);
      const before = reads;
      await send(e);
      assert.equal(reads, before);
      const row = await record();
      assert.equal(row.promotion_id, attempt.promotion_id);
      assert.equal(Number(row.latest_discount_cents), 2000);
      assert.equal(Number(row.latest_amount_paid_cents), 7700);
      assert.equal(row.paid_until.getTime(), item.current_period_end * 1000);
      const receipt = await one(
        "select * from stripe_events where stripe_event_id='evt_retry'",
      );
      assert.ok(receipt.processed_at);
      assert.equal(receipt.last_error_code, null);
      assert.equal(receipt.livemode, live);
      assert.equal(receipt.attempts, 11);
      assert.equal((await usage()).access, "paid");
      assert.equal((await usage("other")).access, "trial");
      const completed = event("checkout.session.completed", checkout, "done");
      await Promise.all([send(completed), send(completed)]);
      assert.equal(
        (await one("select status from stripe_checkout_sessions")).status,
        "complete",
      );
    },
  );
  await t.test(
    "a scheduled early cancellation can shorten paid coverage only",
    async () => {
      const paidEnd = item.current_period_end;
      const shortened = now + 75;
      item.current_period_end = shortened;

      // A shorter item alone, or a different cancellation date, is ambiguous.
      await assert.rejects(update("unexplainedChange"));
      sub.cancel_at = shortened + 1;
      await assert.rejects(update("wrongCutoff"));
      sub.cancel_at = item.current_period_end = paidEnd + 1;
      await assert.rejects(update("beyondInvoice"));
      assert.equal((await record()).paid_until.getTime(), paidEnd * 1000);

      // Stripe keeps the original invoice when cancel_at truncates the item.
      sub.cancel_at = item.current_period_end = shortened;
      line.period.start -= 1;
      await assert.rejects(update("wrongStart"));
      line.period.start = item.current_period_start;
      await update("shortened");
      const row = await record();
      assert.equal(row.paid_until.getTime(), shortened * 1000);
      assert.equal(row.cancel_at.getTime(), shortened * 1000);
      assert.equal(
        (
          await one("select paid_until from trial_usage where user_id='buyer'")
        ).paid_until.getTime(),
        shortened * 1000,
      );
      assert.equal((await usage()).access, "paid");

      sub.cancel_at = null;
      item.current_period_end = paidEnd;
      await update("restored");
      assert.equal((await record()).paid_until.getTime(), paidEnd * 1000);
    },
  );
  await t.test(
    "failed renewal does not extend access and payment recovery restores it",
    async () => {
      const paidEnd = item.current_period_end;
      item.current_period_start = paidEnd;
      item.current_period_end += 3600;
      line.period = { start: paidEnd, end: item.current_period_end };
      Object.assign(invoice, {
        id: "in_next",
        billing_reason: "subscription_cycle",
        total: 9700,
        amount_paid: 0,
        status: "open",
        amount_remaining: 9700,
        total_discount_amounts: [],
      });
      sub.status = "past_due";
      await send(invoiceEvent("failed", "invoice.payment_failed"));
      assert.equal((await record()).paid_until.getTime(), paidEnd * 1000);
      assert.equal((await usage()).access, "paid");

      // Move the previous payment into the past without waiting on wall time.
      await pg.exec(`
        update subscriptions set paid_until=now()-interval '1 second'
          where stripe_subscription_id='sub_test';
        update trial_usage set paid_until=(select paid_until from subscriptions
          where stripe_subscription_id='sub_test') where user_id='buyer';`);
      await send(invoiceEvent("retryFailed", "invoice.payment_failed"));
      const lapsed = await usage();
      assert.equal(lapsed.access, "trial");
      assert.equal(lapsed.remaining, lapsed.freeResponseCap - 1);
      sub.status = "unpaid";
      await update("unpaid");
      assert.equal((await usage()).access, "trial");
      sub.status = "active";
      await update("pending");
      assert.equal((await usage()).access, "trial");
      Object.assign(invoice, {
        status: "paid",
        amount_remaining: 0,
        amount_paid: 9700,
      });
      await send(invoiceEvent("renew"));
      const renewed = await record();
      assert.equal(
        renewed.paid_until.getTime(),
        item.current_period_end * 1000,
      );
      assert.equal(renewed.latest_invoice_id, "in_next");
      assert.equal(Number(renewed.latest_amount_paid_cents), 9700);
      assert.equal(Number(renewed.latest_discount_cents), 0);
      assert.equal((await usage()).access, "paid");
    },
  );
  await t.test(
    "scheduled cancellation keeps coverage, immediate cancellation wins over a racing stale event",
    async () => {
      sub.cancel_at_period_end = true;
      sub.cancel_at = item.current_period_end;
      await update("cancelScheduled");
      assert.equal((await usage()).access, "paid");
      const stale = structuredClone(sub);
      stripe.subscriptions.retrieve = async () => {
        stripe.subscriptions.retrieve = retrieve;
        sub.status = "canceled";
        sub.ended_at = now;
        sub.canceled_at = now;
        await send(event("customer.subscription.deleted", sub, "deleted"));
        return stale;
      };
      await send(invoiceEvent("racing"));
      await send(event("customer.subscription.created", stale, "delayed"));
      assert.equal((await record()).status, "canceled");
      const trial = await usage();
      assert.equal(trial.access, "trial");
      assert.equal(trial.used, 1);
      assert.equal(trial.remaining, trial.freeResponseCap - 1);
    },
  );
  await t.test(
    "duplicate and delayed checkout completions cannot reactivate a canceled membership",
    async () => {
      const original = event("checkout.session.completed", checkout, "done");
      const delayed = { ...original, id: "evt_delayedCheckout" };
      const before = await usage();
      await Promise.all([send(original), send(delayed), send(delayed)]);
      assert.equal((await record()).status, "canceled");
      assert.equal((await record()).paid_until, null);
      assert.equal(before.access, "trial");
      assert.deepEqual(await usage(), before);
      const receipts = await one(
        `select count(*)::int as processed from stripe_events
         where stripe_event_id in ('evt_done','evt_delayedCheckout')
           and processed_at is not null and last_error_code is null`,
      );
      assert.equal(receipts.processed, 2);
    },
  );
}
