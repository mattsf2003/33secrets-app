import { createFileRoute } from "@tanstack/react-router";
import { getSql, withTransaction } from "@/lib/db";
import { sandboxClient } from "@/lib/stripe-pricing.server";
import { handleWebhook } from "@/lib/stripe-webhook.server";

// Stripe authenticates with a signature over the untouched request body.
// This endpoint never uses a browser session or accepts a user ID.
export const Route = createFileRoute("/api/billing/webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
          if (!secret?.startsWith("whsec_"))
            return new Response(null, { status: 503 });
          return await handleWebhook(
            request,
            sandboxClient(),
            secret,
            async () => ({
              sql: await getSql(),
              transaction: withTransaction,
            }),
          );
        } catch {
          console.error(
            "Stripe webhook synchronization failed. Check pending stripe_events.",
          );
          return new Response(null, { status: 503 });
        }
      },
    },
  },
});
