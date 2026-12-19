import Stripe from "stripe";
import { checkoutIdPattern } from "./checkout.ts";
import type { Query } from "./pricing.server.ts";

export const productId = "33secrets_unlimited";
export type StripeMode = "sandbox" | "live";
type Env = Record<string, string | undefined>;

// Only static, non-sensitive messages may leave this module.
export class StripeConfigError extends Error {
  name = "StripeConfigError";
}

// Catalog provisioning runs before a webhook destination is required.
// Neither the deployment target nor the keys can implicitly select a mode.
export function stripeCredentials(env: Env = process.env): {
  mode: StripeMode;
  key: string;
  publishableKey: string;
} {
  const mode = env.STRIPE_MODE?.trim();
  if (mode !== "sandbox" && mode !== "live")
    throw new StripeConfigError("Set STRIPE_MODE to sandbox or live.");
  const key = env.STRIPE_SECRET_KEY?.trim() ?? "";
  const publishableKey = env.VITE_STRIPE_PUBLISHABLE_KEY?.trim() ?? "";
  const prefix = stripeLive(mode) ? "live" : "test";
  if (
    /^sk_(test|live)_\w+$/.exec(key)?.[1] !== prefix ||
    /^pk_(test|live)_\w+$/.exec(publishableKey)?.[1] !== prefix
  )
    throw new StripeConfigError(`Expected matching Stripe ${prefix} keys.`);
  return { mode, key, publishableKey };
}

export function stripeConfig(env: Env = process.env) {
  const credentials = stripeCredentials(env);
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!webhookSecret || !/^whsec_\w+$/.test(webhookSecret))
    throw new StripeConfigError("Missing or invalid Stripe webhook secret.");
  return { ...credentials, webhookSecret };
}

// Never treat an absent or unknown mode as a sandbox selection.
export function stripeLive(mode: StripeMode) {
  if (mode === "live") return true;
  if (mode === "sandbox") return false;
  throw new StripeConfigError("Invalid Stripe mode.");
}

export function matchesStripeMode(mode: StripeMode, livemode: unknown) {
  return livemode === stripeLive(mode);
}

export function matchesCheckoutId(mode: StripeMode, id: string) {
  return (
    checkoutIdPattern.test(id) &&
    matchesStripeMode(mode, id.startsWith("cs_live_"))
  );
}

export function stripeClient(key: string) {
  return new Stripe(key, { timeout: 10000, maxNetworkRetries: 1 });
}

// A database belongs to one Stripe mode, including its archived prices.
// Only explicit setup may start with an empty price history.
export async function checkStripeCatalog(
  sql: Query,
  mode: StripeMode,
  initializing = false,
) {
  const [row] = await sql.query<{ matches: boolean | null }>(
    `SELECT bool_and(livemode=$1 AND stripe_product_id=$2) AS matches
     FROM subscription_prices`,
    [stripeLive(mode), productId],
  );
  if (row?.matches !== true && !(initializing && row?.matches === null))
    throw new StripeConfigError("Stripe catalog mismatch or missing prices.");
}

// Lazy validation keeps authentication, free chat and existing entitlements
// available even if billing is not configured.
export async function requireBillingConfig(sql: Query, env: Env = process.env) {
  const config = stripeConfig(env);
  await checkStripeCatalog(sql, config.mode);
  return config;
}
