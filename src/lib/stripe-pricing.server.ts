import Stripe from "stripe";
import { planCodes, type PlanCode, type Pricing } from "./pricing.ts";
import type { Query, PriceRef, Snapshot } from "./pricing.server";

export const productId = "33secrets_unlimited";
const interval = { monthly: "month", annual: "year" } as const;
export function sandboxClient() {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key?.startsWith("sk_test_"))
    throw new Error("Stripe sandbox key required");
  return new Stripe(key, { timeout: 10000, maxNetworkRetries: 1 });
}

export async function ensureProduct(stripe: Stripe, initialize: boolean) {
  let product;
  try {
    product = await stripe.products.retrieve(productId);
  } catch (error) {
    if (
      !initialize ||
      !(error instanceof Stripe.errors.StripeInvalidRequestError) ||
      error.code !== "resource_missing"
    )
      throw error;
    product = await stripe.products.create(
      {
        id: productId,
        name: "33 Secrets Unlimited",
        metadata: { app: "33secrets" },
      },
      { idempotencyKey: productId },
    );
  }
  if (
    product.deleted ||
    product.livemode ||
    !product.active ||
    product.metadata.app !== "33secrets"
  )
    throw new Error("Unexpected Stripe product");
}

function verify(price: Stripe.Price, code: PlanCode, amount: number): PriceRef {
  if (
    price.livemode ||
    !price.active ||
    price.product !== productId ||
    price.currency !== "usd" ||
    price.unit_amount !== amount ||
    price.recurring?.interval !== interval[code] ||
    price.recurring.interval_count !== 1 ||
    price.recurring.usage_type !== "licensed" ||
    price.billing_scheme !== "per_unit" ||
    price.transform_quantity ||
    price.metadata.plan !== code
  )
    throw new Error("Unexpected Stripe price");
  return { id: price.id, amount, live: false, product: productId };
}

// Reuse a confirmed version after a timeout or database retry. No mutable
// lookup key is shared between different prices or catalog revisions.
export async function preparePrices(
  stripe: Stripe,
  current: Snapshot | null,
  next: Pricing,
) {
  await ensureProduct(stripe, !current);
  const prices = {} as Record<PlanCode, PriceRef>;
  for (const code of planCodes) {
    const amount = next[code].amount;
    const old = current?.prices[code];
    if (old && (old.live || old.product !== productId))
      throw new Error("Stripe catalog mismatch");
    if (old) {
      const verified = verify(
        await stripe.prices.retrieve(old.id),
        code,
        old.amount,
      );
      if (old.amount === amount) {
        prices[code] = verified;
        continue;
      }
    }
    const lookup_key = `${productId}_${code}_v${(current?.revision ?? 0) + 1}_${amount}`;
    const found = await stripe.prices.list({
      lookup_keys: [lookup_key],
      limit: 1,
    });
    const price =
      found.data[0] ??
      (await stripe.prices.create(
        {
          product: productId,
          currency: "usd",
          unit_amount: amount,
          recurring: { interval: interval[code] },
          lookup_key,
          metadata: { plan: code },
        },
        { idempotencyKey: lookup_key },
      ));
    prices[code] = verify(price, code, amount);
  }
  return prices;
}

// Only retire prices no longer selected in the committed database. A failed
// Stripe archive remains visible for retry without undoing a successful save.
export async function retirePrices(stripe: Stripe, sql: Query) {
  const old = await sql.query<{ id: string }>(
    `
    SELECT v.stripe_price_id AS id FROM subscription_prices v
    JOIN subscription_plans p ON p.code=v.plan_code
    WHERE v.stripe_price_id<>p.current_price_id AND v.archived_at IS NULL
      AND v.stripe_product_id=$1 AND NOT v.livemode`,
    [productId],
  );
  for (const { id } of old) {
    await stripe.prices.update(id, { active: false });
    await sql.query(
      "UPDATE subscription_prices SET archived_at=now() WHERE stripe_price_id=$1",
      [id],
    );
  }
}
