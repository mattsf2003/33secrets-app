import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import Stripe from "stripe";
import { getPricing, publishPricing } from "../src/lib/pricing.server.ts";
import { preparePrices } from "../src/lib/stripe-pricing.server.ts";
import { initializeCatalog, setupConfig } from "./setup-stripe.mjs";

const sandbox = {
  STRIPE_MODE: "sandbox",
  DATABASE_URL: "postgres://development",
  STRIPE_SECRET_KEY: "sk_test_example",
  VITE_STRIPE_PUBLISHABLE_KEY: "pk_test_example",
};
const live = {
  STRIPE_MODE: "live",
  DATABASE_URL: "postgres://production",
  STRIPE_SECRET_KEY: "sk_live_example",
  VITE_STRIPE_PUBLISHABLE_KEY: "pk_live_example",
};
const stagingCatalog = { target: "staging", mode: "sandbox" };
const liveCatalog = { target: "production", mode: "live" };
const staging = ["--target", "staging"];
const production = ["--target", "production", "--confirm-live"];

test("local staging must explicitly select a sandbox and never inherits a database", () => {
  const files = {
    ".env": sandbox,
    ".env.staging.local": {
      STRIPE_MODE: "sandbox",
      DATABASE_URL: "postgres://staging",
    },
  };
  const read = (name) => files[name] ?? {};
  const shared = [...staging, "--use-dev-sandbox"];
  assert.equal(setupConfig([], {}, read).url, sandbox.DATABASE_URL);
  assert.throws(() => setupConfig(staging, sandbox, read), /test keys/);
  assert.deepEqual(setupConfig(shared, live, read), {
    ...stagingCatalog,
    url: "postgres://staging",
    key: sandbox.STRIPE_SECRET_KEY,
  });
  files[".env.staging.local"] = live;
  assert.throws(() => setupConfig(staging, {}, read), /confirm-live/);
  assert.throws(() => setupConfig(shared, {}, read), /own Stripe keys/);
  files[".env.staging.local"] = {};
  assert.throws(() => setupConfig(shared, sandbox, read), /DATABASE_URL/);
});

test("setup mode is explicit, independent of hosting and never inferred from the target", () => {
  const config = (args, env) =>
    setupConfig(args, env, () => assert.fail("read a local file"));
  const deploy = ["--on-deploy"];
  assert.equal(config(deploy, live), null);
  for (const VERCEL_ENV of [
    undefined,
    "preview",
    "production",
    "development",
  ]) {
    for (const [optIn, keys, target] of [
      ["staging", sandbox, "staging"],
      ["production-sandbox", sandbox, "production"],
      ["production-live", live, "production"],
    ]) {
      const env = { ...keys, VERCEL_ENV, STRIPE_SETUP_ON_DEPLOY: optIn };
      assert.deepEqual(config(deploy, env), {
        target,
        mode: keys.STRIPE_MODE,
        url: keys.DATABASE_URL,
        key: keys.STRIPE_SECRET_KEY,
      });
      assert.throws(
        () => config(deploy, { ...env, STRIPE_MODE: undefined }),
        /STRIPE_MODE/,
      );
      assert.throws(
        () => config(deploy, { ...env, ...(keys === live ? sandbox : live) }),
        /confirm-live/,
      );
    }
  }
  assert.equal(config(production, live).key, live.STRIPE_SECRET_KEY);
  assert.equal(config(["--target", "production"], sandbox).mode, "sandbox");
  assert.throws(() => config(["--target", "production"], live), /confirm-live/);
  assert.throws(() => config(["--target", "prod"], live), /Choose/);
  assert.throws(
    () => config([...staging, "--confirm-live"], live),
    /confirm-live/,
  );
  assert.throws(() => config(production, sandbox), /confirm-live/);
  assert.throws(
    () =>
      config(production, {
        ...live,
        VITE_STRIPE_PUBLISHABLE_KEY: "pk_test_wrong",
      }),
    /live keys/,
  );
  assert.throws(
    () => config(deploy, { ...live, STRIPE_SETUP_ON_DEPLOY: "true" }),
    /Unknown/,
  );
});

async function fixture(t, livemode = false) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec("create table _migrations(name text primary key)");
  for (const name of [
    "0001_advisor_auth",
    "0002_administrator_roles",
    "0005_subscription_pricing",
  ])
    await db.exec(
      readFileSync(
        new URL("../migrations/" + name + ".sql", import.meta.url),
        "utf8",
      ),
    );
  const pool = {
    query: db.query.bind(db),
    connect: async () => ({ query: db.query.bind(db), release() {} }),
  };
  const sql = { query: async (...args) => (await db.query(...args)).rows };
  let product;
  const prices = [];
  const stripe = {
    products: {
      retrieve: async () => {
        if (!product)
          throw new Stripe.errors.StripeInvalidRequestError({
            code: "resource_missing",
          });
        return product;
      },
      create: async (data) => {
        assert.equal(product, undefined);
        product = { ...data, livemode, active: true };
        return product;
      },
    },
    prices: {
      list: async ({ lookup_keys }) => ({
        data: prices.filter((p) => lookup_keys.includes(p.lookup_key)),
      }),
      retrieve: async (id) => prices.find((p) => p.id === id),
      create: async (data, options) => {
        assert.equal(options.idempotencyKey, data.lookup_key);
        const price = {
          ...data,
          id: "price_" + prices.length,
          livemode,
          active: true,
          billing_scheme: "per_unit",
          recurring: {
            ...data.recurring,
            interval_count: 1,
            usage_type: "licensed",
          },
        };
        prices.push(price);
        return price;
      },
    },
  };
  return { pool, sql, stripe, prices };
}

test("staging recovers after a partial publication rolls back, then preserves admin edits", async (t) => {
  const { pool, sql, stripe, prices } = await fixture(t);
  const run = () => initializeCatalog(pool, stripe, stagingCatalog);
  await sql.query(
    "ALTER TABLE subscription_prices ADD CONSTRAINT simulate_failure CHECK (plan_code <> 'annual')",
  );
  await assert.rejects(run(), /simulate_failure/);
  assert.equal(await getPricing(sql), null);
  assert.deepEqual(await sql.query("SELECT * FROM subscription_prices"), []);
  await sql.query(
    "ALTER TABLE subscription_prices DROP CONSTRAINT simulate_failure",
  );
  const { created, catalog } = await run();
  assert.equal(created, true);
  assert.equal(prices.length, 2);
  assert.ok(prices.every((p) => p.lookup_key.includes("_staging_")));
  assert.deepEqual(catalog.pricing, {
    monthly: { amount: 9700, enabled: true },
    annual: { amount: 91200, enabled: true },
  });
  assert.deepEqual(await run(), { created: false, catalog });
  await sql.query(
    `INSERT INTO "user"(id,name,email,"emailVerified",role) VALUES ('a','Admin','a@example.com',true,'admin')`,
  );
  const next = {
    monthly: { amount: 9900, enabled: false },
    annual: catalog.pricing.annual,
  };
  const refs = await preparePrices(stripe, catalog, next, "sandbox", "staging");
  await publishPricing(sql, 1, next, refs, "a");
  const edited = await getPricing(sql);
  assert.deepEqual(await run(), { created: false, catalog: edited });
  assert.equal(prices.length, 3);
  prices[2].active = false;
  await assert.rejects(run(), /Unexpected Stripe price/);
  assert.deepEqual(await getPricing(sql), edited);
});

test("incomplete catalogs fail before creating any prices", async (t) => {
  const { pool, sql, stripe, prices } = await fixture(t);
  await sql.query("DELETE FROM subscription_plans WHERE code='annual'");
  await assert.rejects(
    initializeCatalog(pool, stripe, stagingCatalog),
    /Incomplete catalog/,
  );
  assert.equal(prices.length, 0);
});

test("live catalog provisioning is isolated from sandbox and default app pricing paths", async (t) => {
  const { pool, stripe, prices } = await fixture(t, true);
  const { catalog } = await initializeCatalog(pool, stripe, liveCatalog);
  assert.ok(catalog.prices.annual.live && catalog.prices.monthly.live);
  assert.equal(
    (await initializeCatalog(pool, stripe, liveCatalog)).created,
    false,
  );
  await assert.rejects(
    initializeCatalog(pool, stripe, stagingCatalog),
    /catalog mismatch/,
  );
  await assert.rejects(
    preparePrices(stripe, catalog, catalog.pricing, "sandbox"),
    /catalog mismatch/,
  );
  assert.equal(prices.length, 2);
});

test("production sandbox uses isolated lookup keys and refuses to convert its catalog to live", async (t) => {
  const { pool, stripe, prices } = await fixture(t);
  const config = { target: "production", mode: "sandbox" };
  await initializeCatalog(pool, stripe, config);
  assert.ok(prices.every((p) => p.lookup_key.includes("_production-sandbox_")));
  await assert.rejects(
    initializeCatalog(pool, stripe, liveCatalog),
    /catalog mismatch/,
  );
  assert.equal(prices.length, 2);
});
