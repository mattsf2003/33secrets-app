import { createFileRoute } from "@tanstack/react-router";
import { billingReviewError } from "@/lib/billing-review";
import { adminReply, adminRequest } from "@/lib/auth/admin-request.server";
import { withTransaction } from "@/lib/db";
import { planCodes } from "@/lib/pricing";
import { checkPromotionPrices, PromotionError } from "@/lib/promotions.server";
import {
  adminPricing,
  getPricing,
  pricingChange,
  publishPricing,
  StalePricing,
} from "@/lib/pricing.server";
import { preparePrices, retirePrices } from "@/lib/stripe-pricing.server";
import { requireBillingConfig, stripeClient } from "@/lib/stripe-config.server";

function handle({ request }: { request: Request }) {
  return adminRequest(request, "pricing:manage", async (sql, actor) => {
    const unavailable = () =>
      adminReply(
        { error: "Pricing hasn’t been set up for this database." },
        503,
      );
    let config;
    try {
      config = await requireBillingConfig(sql);
    } catch {
      return adminReply(
        {
          error:
            "Billing is temporarily unavailable. Check the Stripe settings and price catalog.",
        },
        503,
      );
    }
    const reviewError = billingReviewError(request, config.mode === "live");
    if (reviewError) return adminReply({ error: reviewError }, 409);
    if (request.method === "GET") {
      const data = await adminPricing(sql);
      return data ? adminReply(data) : unavailable();
    }
    const input = pricingChange.safeParse(
      await request.json().catch(() => null),
    );
    if (!input.success)
      return adminReply(
        { error: "Check both prices and plan availability." },
        400,
      );
    const current = await getPricing(sql);
    if (!current) return unavailable();
    const stale = () =>
      adminReply(
        {
          error: "Pricing or your access changed. Reload before editing again.",
        },
        409,
      );
    const { revision, ...next } = input.data;
    if (current.revision !== revision) return stale();
    const changed = planCodes.some(
      (code) =>
        next[code].amount !== current.pricing[code].amount ||
        next[code].enabled !== current.pricing[code].enabled,
    );
    try {
      if (changed) await checkPromotionPrices(sql, next);
    } catch (error) {
      if (error instanceof PromotionError)
        return adminReply({ error: error.message }, 422);
      throw error;
    }
    let stripe, prices;
    try {
      stripe = stripeClient(config.key);
      prices = await preparePrices(stripe, current, next, config.mode);
    } catch {
      return adminReply(
        {
          error:
            "Stripe couldn’t confirm these prices. Published pricing is unchanged. Check the Stripe connection and retry.",
        },
        502,
      );
    }
    if (changed) {
      try {
        await withTransaction(async (tx) => {
          await publishPricing(tx, revision, next, prices, actor.id);
          await checkPromotionPrices(tx, next);
        });
      } catch (error) {
        if (error instanceof StalePricing) return stale();
        if (error instanceof PromotionError)
          return adminReply({ error: error.message }, 422);
        return adminReply(
          {
            error:
              "Couldn’t confirm publication. Reload pricing before retrying.",
          },
          503,
        );
      }
    }
    let archivePending = false;
    try {
      await retirePrices(stripe, sql, config.mode);
    } catch {
      archivePending = true;
    }
    return adminReply({ ...(await adminPricing(sql)), archivePending });
  });
}

export const Route = createFileRoute("/api/admin/pricing")({
  server: { handlers: { GET: handle, POST: handle } },
});
