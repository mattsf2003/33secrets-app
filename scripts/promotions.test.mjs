import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { publishPricing } from "../src/lib/pricing.server.ts";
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
test("private promotions, publication retries, concurrency, stop and regular price controls", async (t) => {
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
    live: false,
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
      reservePromotion(q, { ...terms, action: "create", ...data }, actor),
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
  await tx((q) => stopPromotion(q, codeId, "a"));
  await assert.rejects(sync(codeId, offline), /offline/);
  assert.equal((await getQuote(sql, "TEST")).codeStatus, "invalid");
  await sync(codeId, async () => null);
  assert.equal(
    (await adminPromotions(sql)).items.find((p) => p.id === codeId).status,
    "ended",
  );
});
