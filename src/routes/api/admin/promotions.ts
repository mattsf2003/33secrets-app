import { createFileRoute } from "@tanstack/react-router";
import { billingReviewError } from "@/lib/billing-review";
import { adminReply, adminRequest } from "@/lib/auth/admin-request.server";
import { withTransaction } from "@/lib/db";
import {
  adminPromotions,
  promotionRequest,
  PromotionError,
  reservePromotion,
  stopPromotion,
  syncPromotion,
} from "@/lib/promotions.server";
import { requireBillingConfig, stripeClient } from "@/lib/stripe-config.server";
import { syncStripePromotion } from "@/lib/stripe-promotions.server";

function handle({ request }: { request: Request }) {
  return adminRequest(request, "promotions:manage", async (sql, actor) => {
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
    try {
      if (request.method === "POST") {
        const parsed = promotionRequest.safeParse(
          await request.json().catch(() => null),
        );
        if (!parsed.success)
          return adminReply(
            { error: "Check the name, code, discount and dates." },
            400,
          );
        const data = parsed.data;
        const id =
          data.action === "create"
            ? await withTransaction((tx) =>
                reservePromotion(tx, data, actor.id, config.mode),
              )
            : data.id;
        if (data.action === "end")
          await withTransaction((tx) => stopPromotion(tx, id, actor.id));
        try {
          await withTransaction((tx) =>
            syncPromotion(tx, id, actor.id, (p) =>
              syncStripePromotion(stripeClient(config.key), p, config.mode),
            ),
          );
        } catch (error) {
          if (error instanceof PromotionError) throw error;
          return adminReply(
            {
              error:
                "Stripe couldn’t sync this offer. It’s hidden from customers. Check the Stripe connection and any duplicate Stripe codes, then retry or end the offer.",
              ...(await adminPromotions(sql)),
            },
            502,
          );
        }
      }
      return adminReply(await adminPromotions(sql));
    } catch (error) {
      if (error instanceof PromotionError)
        return adminReply({ error: error.message }, 409);
      throw error;
    }
  });
}
export const Route = createFileRoute("/api/admin/promotions")({
  server: { handlers: { GET: handle, POST: handle } },
});
