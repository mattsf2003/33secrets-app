import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  adminPricing,
  getPricing,
  pricingChange,
  publishPricing,
  StalePricing,
} from "../src/lib/pricing.server.ts";
import {
  annualDetails,
  parsePrice,
  publicPricing,
  usd,
} from "../src/lib/pricing.ts";
import {
  preparePrices,
  retirePrices,
} from "../src/lib/stripe-pricing.server.ts";

const initial = {
  monthly: { amount: 2495, enabled: true },
  annual: { amount: 20340, enabled: true },
};
test("USD input, disabled plans and derived annual savings", () => {
  assert.equal(parsePrice(" 24.95 "), 2495);
  assert.equal(parsePrice("10.5"), 1050);
  assert.equal(parsePrice("0.50"), 50);
  for (const invalid of [
    "",
    "-5",
    "1.001",
    "NaN",
    "0",
    "0.49",
    "1000000",
    "1e3",
  ])
    assert.equal(parsePrice(invalid), null);
  assert.equal(usd(20340), "$203.40");
  assert.deepEqual(annualDetails(20340, 2495), {
    monthlyEquivalent: 1695,
    savings: 9600,
    percent: 32,
  });
  assert.equal(annualDetails(20500).percent, 0);
  assert.equal(annualDetails(25000, 2000).percent, 0);
  assert.deepEqual(
    publicPricing({ ...initial, annual: { amount: 20340, enabled: false } }),
    { monthly: 2495 },
  );
  for (const amount of [0, 1.1, 100000000, "2495"])
    assert.equal(
      pricingChange.safeParse({
        ...initial,
        monthly: { amount, enabled: true },
        revision: 0,
      }).success,
      false,
    );
  assert.equal(
    pricingChange.safeParse({ ...initial, revision: 0, id: "forged" }).success,
    false,
  );
});

for (const mode of ["sandbox", "live"])
  test(
    mode +
      " publication and retirement preserve pricing through failures and stale edits",
    (t) => pricingTests(t, mode),
  );

async function pricingTests(t, mode) {
  const live = mode === "live";
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`create table _migrations(name text primary key);
    create role anon; create role authenticated; create role service_role;
    alter default privileges in schema public grant all on tables to anon,authenticated,service_role;`);
  for (const file of [
    "0001_advisor_auth",
    "0002_administrator_roles",
    "0005_subscription_pricing",
  ])
    await db.exec(
      readFileSync(
        new URL("../migrations/" + file + ".sql", import.meta.url),
        "utf8",
      ),
    );
  await db.exec(
    `insert into "user"(id,name,email,"emailVerified",role) values ('a','Taylor','a@example.com',false,'admin'),('b','Jamie','b@example.com',false,'customer')`,
  );
  const queryFor = (client) => ({
    query: async (text, params) => (await client.query(text, params)).rows,
  });
  const sql = queryFor(db);
  const publish = (...args) =>
    db.transaction((tx) => publishPricing(queryFor(tx), ...args));
  const restricted =
    await sql.query(`select relname from pg_class c where relname in ('subscription_plans','subscription_prices')
    and relrowsecurity and not exists (select from pg_roles r where rolname in ('anon','authenticated','service_role')
      and has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE'))`);
  assert.equal(restricted.length, 2);
  const catalog = [];
  const stripe = {
    products: {
      retrieve: async () => ({
        active: true,
        livemode: live,
        metadata: { app: "33secrets" },
      }),
    },
    prices: {
      list: async ({ lookup_keys }) => ({
        data: catalog.filter((p) => lookup_keys.includes(p.lookup_key)),
      }),
      retrieve: async (id) => catalog.find((p) => p.id === id),
      create: async (params) => {
        const row = {
          ...params,
          id: "price_" + catalog.length,
          active: true,
          livemode: live,
          billing_scheme: "per_unit",
          recurring: {
            ...params.recurring,
            interval_count: 1,
            usage_type: "licensed",
          },
        };
        catalog.push(row);
        return row;
      },
      update: async (id, patch) =>
        Object.assign(
          catalog.find((p) => p.id === id),
          patch,
        ),
    },
  };
  assert.equal(await getPricing(sql), null);
  const prices = await preparePrices(stripe, null, initial, mode);
  await publish(0, initial, prices, null);
  const current = await getPricing(sql);
  assert.deepEqual(current.pricing, initial);
  await preparePrices(stripe, current, initial, mode);
  assert.equal(catalog.length, 2);
  const revised = {
    monthly: { amount: 2995, enabled: true },
    annual: { amount: 20340, enabled: false },
  };
  const create = stripe.prices.create;
  stripe.prices.create = async () => {
    throw new Error("Offline");
  };
  await assert.rejects(
    preparePrices(stripe, current, revised, mode),
    /Offline/,
  );
  stripe.prices.create = create;
  const changes = await preparePrices(stripe, current, revised, mode);
  await preparePrices(stripe, current, revised, mode);
  assert.equal(catalog.length, 3);
  assert.deepEqual(changes.annual, prices.annual);
  await assert.rejects(publish(1, revised, changes, "b"), StalePricing);
  assert.deepEqual(await getPricing(sql), current);
  await publish(1, revised, changes, "a");
  await assert.rejects(publish(1, initial, prices, "a"), StalePricing);
  assert.deepEqual(publicPricing((await getPricing(sql)).pricing), {
    monthly: 2995,
  });
  const update = stripe.prices.update;
  stripe.prices.update = async () => {
    throw new Error("Unavailable");
  };
  await assert.rejects(retirePrices(stripe, sql, mode));
  assert.equal((await adminPricing(sql)).history[0].archived, false);
  stripe.prices.update = update;
  await retirePrices(stripe, sql, mode);
  const result = await adminPricing(sql);
  assert.equal(result.history.length, 1);
  assert.equal(result.history[0].amount, 2495);
  assert.equal(result.history[0].archived, true);
  assert.equal(result.updatedBy, "Taylor");
  assert.equal(result.live, live);
  assert.equal(catalog[0].active, false);
  assert.equal(catalog[2].active, true);
  catalog[2].livemode = !live;
  await assert.rejects(
    preparePrices(stripe, await getPricing(sql), revised, mode),
    /Unexpected Stripe price/,
  );
  catalog[2].livemode = live;
  if (live) return;
  await t.test(
    "Preview edits and retirement stay inside the staging sandbox catalog",
    async (t) => {
      const original = process.env.VERCEL_ENV;
      t.after(() => {
        if (original === undefined) delete process.env.VERCEL_ENV;
        else process.env.VERCEL_ENV = original;
      });
      process.env.VERCEL_ENV = "development";
      const snapshot = await getPricing(sql);
      const next = { ...revised, monthly: { amount: 3900, enabled: true } };
      const dev = await preparePrices(stripe, snapshot, next, "sandbox");
      const byId = (id) => catalog.find((p) => p.id === id);
      assert.match(
        byId(dev.monthly.id).lookup_key,
        /_development_monthly_v3_3900$/,
      );

      // Reproduce the unscoped monthly price left by the previous Preview.
      catalog[2].lookup_key = "33secrets_unlimited_monthly_v2_2995";
      process.env.VERCEL_ENV = "preview";
      const preview = await preparePrices(stripe, snapshot, next, "sandbox");
      assert.notEqual(preview.monthly.id, dev.monthly.id);
      assert.match(
        byId(preview.monthly.id).lookup_key,
        /_staging_monthly_v3_3900$/,
      );
      assert.deepEqual(
        await preparePrices(stripe, snapshot, next, "sandbox"),
        preview,
      );
      await publish(2, next, preview, "a");
      await retirePrices(stripe, sql, mode);
      assert.equal(catalog[2].active, true);
      assert.equal(
        (await adminPricing(sql)).history.every((row) => row.archived),
        true,
      );

      const restore = await preparePrices(
        stripe,
        await getPricing(sql),
        initial,
        "sandbox",
      );
      await publish(3, initial, restore, "a");
      await retirePrices(stripe, sql, mode);
      assert.equal(byId(preview.monthly.id).active, false);
      assert.equal(byId(dev.monthly.id).active, true);
      assert.equal(byId(restore.monthly.id).active, true);
    },
  );
}
