import Stripe from "stripe";
import { ensureProduct, productId } from "./stripe-pricing.server.ts";
import { stripeLive, type StripeMode } from "./stripe-config.server.ts";
import type { Promotion } from "./promotions.ts";

function verifyCode(
  item: Stripe.PromotionCode,
  p: Promotion,
  live: boolean,
  couponId: string,
) {
  const coupon = item.promotion?.coupon;
  if (
    item.livemode !== live ||
    item.metadata?.campaign !== p.id ||
    item.metadata?.app !== "33secrets" ||
    (typeof coupon === "string" ? coupon : coupon?.id) !== couponId
  )
    throw new Error("Unexpected promotion code");
}

// The deterministic coupon ID lets retries recover even after Stripe's
// idempotency window or a local commit failure.
export async function syncStripePromotion(
  stripe: Stripe,
  p: Promotion,
  mode: StripeMode,
) {
  const live = stripeLive(mode);
  const id = "33s_" + p.id;
  const metadata = {
    app: "33secrets",
    campaign: p.id,
    scope: p.scope,
    starts_at: String(p.startsAt),
  };
  await ensureProduct(stripe, false, live);
  const coupon = await stripe.coupons.retrieve(id).catch((error) => {
    if (
      error instanceof Stripe.errors.StripeInvalidRequestError &&
      error.code === "resource_missing"
    )
      return null;
    throw error;
  });
  if (
    coupon &&
    (coupon.id !== id ||
      coupon.livemode !== live ||
      coupon.metadata?.campaign !== p.id ||
      coupon.metadata?.app !== "33secrets")
  )
    throw new Error("Unrecognized coupon");
  if (p.status === "ending") {
    if (coupon) {
      const active = await stripe.promotionCodes.list({
        coupon: id,
        active: true,
        limit: 100,
      });
      if (active.has_more) throw new Error("Unexpected promotion codes");
      for (const item of active.data) verifyCode(item, p, live, id);
      for (const item of active.data) {
        await stripe.promotionCodes.update(item.id, { active: false });
      }
      await stripe.coupons.del(id);
    }
    return null;
  }
  const terms =
    p.kind === "fixed"
      ? { amount_off: p.value, currency: "usd" }
      : { percent_off: p.value };
  const saved =
    coupon ??
    (await stripe.coupons.create(
      {
        id,
        name: p.name,
        ...terms,
        duration: p.duration,
        redeem_by: p.endsAt,
        applies_to: { products: [productId] },
        metadata,
      },
      { idempotencyKey: id },
    ));
  if (
    saved.id !== id ||
    saved.livemode !== live ||
    saved.metadata?.app !== "33secrets" ||
    !saved.valid ||
    saved.duration !== p.duration ||
    saved.redeem_by !== p.endsAt ||
    saved.metadata?.campaign !== p.id ||
    (p.kind === "fixed"
      ? saved.amount_off !== p.value || saved.currency !== "usd"
      : saved.percent_off !== p.value)
  )
    throw new Error("Unexpected coupon terms");
  if (!p.code) return { coupon: id, promotionCode: null };
  const active = await stripe.promotionCodes.list({
    coupon: id,
    active: true,
    limit: 1,
  });
  const item =
    active.data[0] ??
    (await stripe.promotionCodes.create(
      {
        promotion: { type: "coupon", coupon: id },
        code: p.code,
        expires_at: p.endsAt,
        metadata,
      },
      { idempotencyKey: id + "_code" },
    ));
  verifyCode(item, p, live, id);
  if (
    !item.active ||
    item.code.toUpperCase() !== p.code ||
    item.expires_at !== p.endsAt
  )
    throw new Error("Unexpected promotion code");
  return { coupon: id, promotionCode: item.id };
}
