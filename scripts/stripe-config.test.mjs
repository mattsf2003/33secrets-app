import assert from "node:assert/strict";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import {
  checkStripeCatalog,
  matchesStripeMode,
  requireBillingConfig,
  stripeConfig,
  stripeCredentials,
  StripeConfigError,
} from "../src/lib/stripe-config.server.ts";

const sandbox = {
  STRIPE_MODE: "sandbox",
  STRIPE_SECRET_KEY: "sk_test_fixture",
  VITE_STRIPE_PUBLISHABLE_KEY: "pk_test_fixture",
  STRIPE_WEBHOOK_SECRET: "whsec_fixture",
};
const live = {
  STRIPE_MODE: "live",
  STRIPE_SECRET_KEY: "sk_live_fixture",
  VITE_STRIPE_PUBLISHABLE_KEY: "pk_live_fixture",
  STRIPE_WEBHOOK_SECRET: "whsec_other_fixture",
};

test("only STRIPE_MODE selects the expected mode across hosting environments", () => {
  for (const env of [sandbox, live]) {
    for (const VERCEL_ENV of [
      "production",
      "preview",
      "development",
      undefined,
    ]) {
      const config = stripeConfig({ ...env, VERCEL_ENV });
      assert.equal(config.mode, env.STRIPE_MODE);
      assert.equal(config.publishableKey, env.VITE_STRIPE_PUBLISHABLE_KEY);
      assert.equal(config.key, env.STRIPE_SECRET_KEY);
      assert.equal(config.webhookSecret, env.STRIPE_WEBHOOK_SECRET);
    }
  }
  for (const STRIPE_MODE of [
    undefined,
    "",
    "  ",
    "test",
    "production",
    "LIVE",
  ]) {
    assert.throws(
      () => stripeConfig({ ...live, STRIPE_MODE }),
      StripeConfigError,
    );
  }
});

test("invalid keys and signing secrets fail closed without exposing credentials", () => {
  for (const env of [sandbox, live]) {
    const wrong = env === live ? sandbox : live;
    for (const change of [
      { STRIPE_SECRET_KEY: wrong.STRIPE_SECRET_KEY },
      { VITE_STRIPE_PUBLISHABLE_KEY: wrong.VITE_STRIPE_PUBLISHABLE_KEY },
      { STRIPE_MODE: wrong.STRIPE_MODE },
      { STRIPE_SECRET_KEY: undefined },
      { VITE_STRIPE_PUBLISHABLE_KEY: undefined },
      { STRIPE_SECRET_KEY: "sk_test_" },
      { VITE_STRIPE_PUBLISHABLE_KEY: "pk_live_" },
      { STRIPE_WEBHOOK_SECRET: "whsec_" },
      { STRIPE_WEBHOOK_SECRET: undefined },
      { STRIPE_WEBHOOK_SECRET: "sk_test_fixture" },
      { STRIPE_MODE: "sk_test_fixture" },
    ]) {
      assert.throws(
        () => stripeConfig({ ...env, ...change }),
        (error) => {
          assert.ok(error instanceof StripeConfigError);
          assert.doesNotMatch(String(error), /fixture|sk_|pk_|whsec_/);
          return true;
        },
      );
    }
    assert.equal(
      stripeCredentials({ ...env, STRIPE_WEBHOOK_SECRET: undefined }).mode,
      env.STRIPE_MODE,
    );
  }
});

test("Stripe object flags must be explicit booleans matching the configured mode", () => {
  for (const mode of ["live", "sandbox"]) {
    assert.equal(matchesStripeMode(mode, mode === "live"), true);
    for (const flag of [mode !== "live", null, undefined, 0, "false"]) {
      assert.equal(matchesStripeMode(mode, flag), false);
    }
  }
});

test("invalid settings in either mode stop before accessing the database", async () => {
  const sql = { query: () => assert.fail("unexpected SQL") };
  for (const env of [
    {},
    { ...live, STRIPE_WEBHOOK_SECRET: undefined },
    { ...sandbox, STRIPE_WEBHOOK_SECRET: "" },
  ])
    await assert.rejects(requireBillingConfig(sql, env), StripeConfigError);
});

test("catalog validation blocks missing, foreign and mixed price history before billing", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const sql = { query: async (...args) => (await db.query(...args)).rows };
  await db.exec('create table "user" (id text primary key)');
  await db.exec(
    readFileSync(
      new URL("../migrations/0005_subscription_pricing.sql", import.meta.url),
      "utf8",
    ),
  );
  await checkStripeCatalog(sql, "sandbox", true);
  await assert.rejects(requireBillingConfig(sql, sandbox), /catalog mismatch/);
  await db.exec(`
    insert into subscription_prices(stripe_price_id,plan_code,amount_cents,livemode,currency,stripe_product_id)
      values ('price_1','monthly',9700,false,'usd','33secrets_unlimited'),
      ('price_2','annual',91200,false,'usd','33secrets_unlimited');
    update subscription_plans set current_price_id=case when code='annual' then 'price_2' else 'price_1' end;`);
  assert.equal(
    (await requireBillingConfig(sql, { ...sandbox, VERCEL_ENV: "production" }))
      .mode,
    "sandbox",
  );
  await assert.rejects(
    checkStripeCatalog(sql, "live", true),
    /catalog mismatch/,
  );
  await db.exec(`insert into subscription_prices(stripe_price_id,plan_code,amount_cents,livemode,currency,stripe_product_id,archived_at)
    values ('price_old','monthly',9000,true,'usd','33secrets_unlimited',now())`);
  await assert.rejects(requireBillingConfig(sql, sandbox), /catalog mismatch/);
  await db.exec("update subscription_prices set livemode=true");
  await checkStripeCatalog(sql, "live");
  assert.equal(
    (await requireBillingConfig(sql, { ...live, VERCEL_ENV: "preview" })).mode,
    "live",
  );
  await assert.rejects(requireBillingConfig(sql, sandbox), /catalog mismatch/);
  await db.exec(
    "update subscription_prices set stripe_product_id='another_product'",
  );
  await assert.rejects(checkStripeCatalog(sql, "live"), /catalog mismatch/);
});
