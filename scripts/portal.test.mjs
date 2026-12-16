import assert from "node:assert/strict";
import { test } from "node:test";
import {
  portalConfiguration,
  createPortalSession,
} from "../src/lib/stripe-portal.server.ts";

function fixture() {
  const configs = [{ id: "bpc_unrelated", metadata: { app: "other" } }];
  const sessions = [];
  const stripe = {
    billingPortal: {
      configurations: {
        list: () => configs,
        create: async (params) => {
          const entry = {
            ...params,
            id: "bpc_test",
            active: true,
            livemode: false,
          };
          configs.push(entry);
          return entry;
        },
      },
      sessions: {
        create: async (params) => {
          sessions.push(params);
          return {
            ...params,
            livemode: false,
            url: "https://billing.stripe.com/p/session/test" + sessions.length,
          };
        },
      },
    },
  };
  return { stripe, configs, sessions };
}

test("only setup creates an app-specific portal and repeat setup preserves it", async () => {
  const { stripe, configs } = fixture();
  await assert.rejects(portalConfiguration(stripe), /unavailable/);
  assert.equal(await portalConfiguration(stripe, true), "bpc_test");
  assert.equal(await portalConfiguration(stripe, true), "bpc_test");
  assert.equal(configs.length, 2);
  const f = configs[1].features;
  assert(f.invoice_history.enabled && f.payment_method_update.enabled);
  assert.equal(f.subscription_cancel.mode, "at_period_end");
  assert.equal(f.subscription_update.enabled, false);
  assert.equal(f.customer_update.enabled, false);
});

test("portal sessions use the verified customer, a fixed destination and fresh short-lived links", async () => {
  const { stripe, sessions } = fixture();
  await portalConfiguration(stripe, true);
  const open = (customer) =>
    createPortalSession(stripe, customer, "https://app.example.com");
  assert.notEqual(await open("cus_one"), await open("cus_two"));
  assert.deepEqual(
    sessions,
    ["cus_one", "cus_two"].map((customer) => ({
      customer,
      configuration: "bpc_test",
      return_url: "https://app.example.com/login?billing=return",
    })),
  );
  const create = stripe.billingPortal.sessions.create;
  for (const invalid of [
    { customer: "cus_other" },
    { configuration: "bpc_other" },
    { livemode: true },
    { return_url: "https://example.org" },
    { url: "https://billing.stripe.com.example.org/p" },
    { url: "https://evil@billing.stripe.com/p" },
  ]) {
    stripe.billingPortal.sessions.create = async (params) => ({
      ...(await create(params)),
      ...invalid,
    });
    await assert.rejects(open("cus_one"), /Unexpected/);
  }
});

test("ambiguous, inactive, live and unsafe configurations never start a session", async () => {
  const { stripe, configs, sessions } = fixture();
  await portalConfiguration(stripe, true);
  const open = () =>
    createPortalSession(stripe, "cus_one", "https://app.example.com");
  const original = structuredClone(configs[1]);
  for (const change of [
    { active: false },
    { livemode: true },
    { login_page: { enabled: true } },
  ]) {
    configs[1] = { ...original, ...change };
    await assert.rejects(open());
  }
  for (const key of [
    "subscription_update",
    "customer_update",
    "subscription_pause",
    "subscription_cancel",
    "payment_method_update",
    "invoice_history",
  ]) {
    configs[1] = structuredClone(original);
    configs[1].features[key] =
      key === "subscription_cancel"
        ? { enabled: true, mode: "immediately" }
        : { enabled: !original.features[key]?.enabled };
    await assert.rejects(open());
  }
  configs[1] = original;
  configs.push({ ...original, id: "bpc_duplicate" });
  await assert.rejects(open(), /Multiple/);
  assert.equal(sessions.length, 0);
});
