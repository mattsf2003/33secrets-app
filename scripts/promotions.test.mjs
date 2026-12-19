import { test } from "node:test";
import Stripe from "stripe";
import { syncStripePromotion } from "../src/lib/stripe-promotions.server.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { publishPricing } from "../src/lib/pricing.server.ts";
import { promotionTimeline } from "../src/lib/promotions.ts";
import {
  adminPromotions,
  checkPromotionPrices,
  getQuote,
  nowSeconds,
  promotionRequest,
  reservePromotion,
  resolveOffers,
  stopPromotion,
  syncPromotion,
} from "../src/lib/promotions.server.ts";
const now = nowSeconds();
const terms = {
  name: "Weekend",
  kind: "percent",
  value: 25,
  scope: "both",
  duration: "once",
  code: null,
  startsAt: now,
  endsAt: now + 3600,
};
const sale = {
  ...terms,
  id: "campaign",
  status: "published",
  coupon: "internal",
  promotionCode: null,
};
const coded = {
  ...sale,
  id: "special",
  name: "Member",
  kind: "fixed",
  value: 3000,
  scope: "monthly",
  code: "PRIVATE",
  duration: "forever",
  promotionCode: "internal-promo",
};
const plans = { monthly: 9700, annual: 91200 };
test("a published offer progresses through scheduled, active and naturally expired dates", () => {
  const scheduled = promotionTimeline(sale, now - 1);
  assert.equal(scheduled.label, "Scheduled");
  assert.equal(scheduled.past, false);
  assert.deepEqual(
    scheduled.dates.map((d) => d.label),
    ["Starts", "Ends"],
  );
  const current = promotionTimeline(sale, now);
  assert.equal(current.label, "Active");
  assert.deepEqual(
    current.dates.map((d) => d.label),
    ["Started", "Ends"],
  );
  const expired = promotionTimeline(sale, sale.endsAt);
  assert.equal(expired.label, "Expired");
  assert.equal(expired.past, true);
  assert.deepEqual(expired.dates, [
    { label: "Started", at: now },
    { label: "Expired", at: sale.endsAt },
  ]);
});

test("history keeps the early stop and original deadline distinct, even after that deadline", () => {
  const stoppedAt = now + 300.75;
  const ended = { ...sale, status: "ended", stoppedAt };
  const history = promotionTimeline(ended, sale.endsAt + 1);
  assert.equal(history.label, "Ended early");
  assert.equal(history.past, true);
  assert.deepEqual(history.dates, [
    { label: "Started", at: now },
    { label: "Ended", at: stoppedAt },
    { label: "Originally scheduled to end", at: sale.endsAt },
  ]);
  assert.equal(
    promotionTimeline({ ...ended, stoppedAt: sale.endsAt }, sale.endsAt).label,
    "Expired",
  );
});

test("cancellation before the scheduled start never claims the offer ran", () => {
  const history = promotionTimeline(
    { ...sale, status: "ended", stoppedAt: now - 60 },
    now + 500,
  );
  assert.equal(history.label, "Canceled before start");
  assert.equal(history.past, true);
  assert.deepEqual(history.dates, [
    { label: "Canceled", at: now - 60 },
    { label: "Scheduled start", at: now },
    { label: "Scheduled end", at: sale.endsAt },
  ]);
});

test("a missing historical stop time is not invented from the schedule", () => {
  const history = promotionTimeline(
    { ...sale, status: "ended", stoppedAt: null },
    now,
  );
  assert.equal(history.label, "Ended");
  assert.deepEqual(
    history.dates.map((d) => d.label),
    ["Scheduled start", "Scheduled end"],
  );
});

test("publication and cleanup failures stay available for retry", () => {
  const pending = promotionTimeline({ ...sale, status: "pending" }, now);
  assert.equal(pending.past, false);
  assert.equal(pending.label, "Sync pending");
  const cleanup = promotionTimeline(
    { ...sale, status: "ending", stoppedAt: now + 10 },
    sale.endsAt + 10,
  );
  assert.equal(cleanup.past, false);
  assert.equal(cleanup.label, "Cleanup pending");
  assert.deepEqual(cleanup.dates[0], { label: "Stop requested", at: now + 10 });
});

test("automatic sale starts inclusively, ends exclusively, and never leaks code or Stripe references", () => {
  const quote = (at) => resolveOffers(plans, [sale, coded], null, at).quote;
  assert.equal(quote(now - 1).offers, undefined);
  assert.equal(quote(now).offers.monthly.amount, 7275);
  assert.equal(quote(now).offers.annual.amount, 68400);
  assert.doesNotMatch(JSON.stringify(quote(now)), /PRIVATE|internal|Member/);
  assert.deepEqual(quote(terms.endsAt), plans);
  for (const status of ["ended", "ending", "pending"])
    assert.deepEqual(
      resolveOffers(plans, [{ ...sale, status }], null, now).quote,
      plans,
    );
});
test("one offer per plan, best eligible savings, tie favors recurring, hidden plans excluded", () => {
  const result = resolveOffers(plans, [sale, coded], "PRIVATE", now);
  assert.equal(result.quote.codeStatus, "applied");
  assert.equal(result.quote.offers.monthly.amount, 6700);
  assert.equal(result.quote.offers.monthly.duration, "forever");
  assert.equal(result.selected.monthly.promotionCode, "internal-promo");
  assert.equal(result.selected.annual.coupon, "internal");
  assert.equal(
    resolveOffers(plans, [{ ...coded, value: 500 }, sale], "PRIVATE", now).quote
      .codeStatus,
    "better-sale",
  );
  assert.equal(
    resolveOffers(plans, [{ ...coded, value: 2425 }, sale], "PRIVATE", now)
      .quote.offers.monthly.byCode,
    true,
  );
  assert.equal(
    resolveOffers({ annual: 91200 }, [coded], "PRIVATE", now).quote.codeStatus,
    "invalid",
  );
});
test("only valid create fields and normalized promo codes", () => {
  const create = { ...terms, action: "create", code: " black-friday " };
  assert.equal(promotionRequest.parse(create).code, "BLACK-FRIDAY");
  for (const change of [
    { code: "?" },
    { stoppedAt: now },
    { coupon: "fake" },
    { scope: "all" },
    { value: 1.2 },
    { value: 0 },
    { duration: "other" },
  ])
    assert.equal(
      promotionRequest.safeParse({ ...create, ...change }).success,
      false,
    );
});
for (const mode of ["sandbox", "live"])
  test(
    mode +
      " private promotions, publication retries, concurrency, stop and regular price controls",
    (t) => promotionTests(t, mode),
  );

async function promotionTests(t, mode) {
  const live = mode === "live";
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(
    "create table _migrations(name text primary key); create role anon; create role authenticated; create role service_role; alter default privileges in schema public grant all on tables to anon,authenticated,service_role;",
  );
  for (const file of [
    "0001_advisor_auth",
    "0002_administrator_roles",
    "0005_subscription_pricing",
    "0006_promotions",
  ])
    await db.exec(
      readFileSync(
        new URL("../migrations/" + file + ".sql", import.meta.url),
        "utf8",
      ),
    );
  await db.exec(
    `insert into "user"(id,name,email,"emailVerified",role) values ('a','Admin','a@example.com',false,'admin'),('b','Customer','b@example.com',false,'customer')`,
  );
  const queryFor = (c) => ({
    query: async (text, args) => (await c.query(text, args)).rows,
  });
  const sql = queryFor(db);
  const tx = (fn) => db.transaction((client) => fn(queryFor(client)));
  assert.equal(
    (
      await sql.query(`select relname from pg_class c where relname='subscription_promotions'
 and relrowsecurity and not exists(select from pg_roles r where rolname in ('anon','authenticated','service_role')
 and has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE'))`)
    ).length,
    1,
  );
  const pricing = {
    monthly: { amount: 9700, enabled: true },
    annual: { amount: 91200, enabled: true },
  };
  const ref = (plan) => ({
    id: plan,
    amount: pricing[plan].amount,
    product: "33secrets_unlimited",
    live,
  });
  await tx((q) =>
    publishPricing(
      q,
      0,
      pricing,
      { monthly: ref("monthly"), annual: ref("annual") },
      null,
    ),
  );
  const create = (data = {}, actor = "a") =>
    tx((q) =>
      reservePromotion(q, { ...terms, action: "create", ...data }, actor, mode),
    );
  assert.equal((await adminPromotions(sql)).live, live);
  await assert.rejects(
    tx((q) =>
      reservePromotion(
        q,
        { ...terms, action: "create" },
        "a",
        live ? "sandbox" : "live",
      ),
    ),
    /Set up Stripe pricing/,
  );
  await assert.rejects(create({}, "b"), /Administrator/);
  await assert.rejects(create({ value: 100 }), /percentage/);
  await assert.rejects(create({ kind: "fixed", value: 9699 }), /discount/);
  await assert.rejects(create({ endsAt: now - 1 }), /end/);
  const results = await Promise.allSettled([create(), create()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const id = results.find((r) => r.status === "fulfilled").value;
  const sync = (id, fn) => tx((q) => syncPromotion(q, id, "a", fn));
  const offline = async () => {
    throw Error("offline");
  };
  await assert.rejects(sync(id, offline), /offline/);
  assert.deepEqual(await getQuote(sql, null), plans);
  await sync(id, async () => ({ coupon: "coupon1", promotionCode: null }));
  assert.equal((await getQuote(sql, null)).offers.annual.amount, 68400);
  await assert.rejects(create({ scope: "annual" }), /already/);
  await create({ startsAt: terms.endsAt, endsAt: terms.endsAt + 600 });
  const codeId = await create({
    code: "TEST",
    kind: "fixed",
    value: 3000,
    scope: "monthly",
  });
  await assert.rejects(create({ code: "TEST" }), /already/);
  await sync(codeId, async () => ({
    coupon: "coupon2",
    promotionCode: "promo2",
  }));
  assert.equal((await getQuote(sql, "TEST")).offers.monthly.amount, 6700);
  assert.equal((await getQuote(sql, null)).offers.monthly.amount, 7275);
  await assert.rejects(
    checkPromotionPrices(sql, {
      ...pricing,
      monthly: { amount: 2000, enabled: true },
    }),
    /too large/,
  );
  const readCode = async () =>
    (await adminPromotions(sql)).items.find((p) => p.id === codeId);
  assert.equal((await readCode()).stoppedAt, null);
  assert.doesNotMatch(JSON.stringify(await getQuote(sql, "TEST")), /stoppedAt/);
  await tx((q) => stopPromotion(q, codeId, "a"));
  await assert.rejects(sync(codeId, offline), /offline/);
  const stopping = await readCode();
  assert.equal(stopping.status, "ending");
  assert.ok(
    stopping.stoppedAt >= stopping.startsAt &&
      stopping.stoppedAt < stopping.endsAt,
  );
  assert.equal((await getQuote(sql, "TEST")).codeStatus, "invalid");
  await sync(codeId, async () => null);
  const stopped = await readCode();
  assert.equal(stopped.status, "ended");
  assert.equal(stopped.stoppedAt, stopping.stoppedAt);
  assert.equal(stopped.endsAt, terms.endsAt);
  assert.equal(promotionTimeline(stopped, nowSeconds()).label, "Ended early");
}

for (const mode of ["sandbox", "live"]) {
  test(
    mode +
      " Stripe coupons and codes support retries and reject cross-mode cleanup",
    async () => {
      const live = mode === "live";
      const coupons = new Map();
      const codes = [];
      const stripe = {
        products: {
          retrieve: async (id) => ({
            id,
            livemode: live,
            active: true,
            metadata: { app: "33secrets" },
          }),
        },
        coupons: {
          retrieve: async (id) => {
            if (!coupons.has(id))
              throw new Stripe.errors.StripeInvalidRequestError({
                code: "resource_missing",
              });
            return coupons.get(id);
          },
          create: async (params, { idempotencyKey }) => {
            assert.equal(idempotencyKey, params.id);
            assert.deepEqual(params.applies_to.products, [
              "33secrets_unlimited",
            ]);
            const saved = { ...params, valid: true, livemode: live };
            coupons.set(params.id, saved);
            return saved;
          },
          del: async (id) => coupons.delete(id),
        },
        promotionCodes: {
          list: async ({ coupon }) => ({
            data: codes.filter(
              (item) => item.active && item.promotion.coupon === coupon,
            ),
            has_more: false,
          }),
          create: async (params) => {
            const code = {
              ...params,
              id: "promo_fake",
              active: true,
              livemode: live,
            };
            codes.push(code);
            return code;
          },
          update: async (id, patch) =>
            Object.assign(
              codes.find((item) => item.id === id),
              patch,
            ),
        },
      };
      const sync = (p) => syncStripePromotion(stripe, p, mode);
      const automatic = { ...terms, id: "auto", status: "pending" };
      const offer = {
        ...automatic,
        id: "coded",
        code: "TEST25",
        kind: "fixed",
        value: 2500,
        duration: "forever",
      };
      const saleRef = await sync(automatic);
      assert.equal(saleRef.promotionCode, null);
      assert.equal(coupons.get(saleRef.coupon).percent_off, 25);
      const ref = await sync(offer);
      assert.deepEqual(await sync(offer), ref);
      assert.equal(codes.length, 1);
      assert.equal(ref.promotionCode, codes[0].id);
      const saved = coupons.get(ref.coupon);
      assert.equal(saved.amount_off, 2500);
      assert.equal(saved.duration, "forever");
      assert.equal(saved.currency, "usd");
      const ending = { ...offer, status: "ending" };
      saved.livemode = !live;
      await assert.rejects(sync(ending), /Unrecognized coupon/);
      saved.livemode = live;
      codes[0].livemode = !live;
      await assert.rejects(sync(offer), /Unexpected promotion code/);
      await assert.rejects(sync(ending), /Unexpected promotion code/);
      assert.equal(codes[0].active, true);
      assert.equal(coupons.size, 2);
      codes[0].livemode = live;
      assert.equal(await sync(ending), null);
      assert.equal(await sync(ending), null);
      assert.equal(codes[0].active, false);
      assert.equal(coupons.has(ref.coupon), false);
      assert.equal(coupons.has(saleRef.coupon), true);
    },
  );
}
