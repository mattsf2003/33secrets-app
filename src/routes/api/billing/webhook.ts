import { createFileRoute } from "@tanstack/react-router";
import { getSql, withTransaction } from "@/lib/db";
import {
  stripeConfig,
  stripeClient,
  StripeConfigError,
} from "@/lib/stripe-config.server";
import { handleWebhook } from "@/lib/stripe-webhook.server";

// Stripe authenticates with a signature over the untouched request body.
// This endpoint never uses a browser session or accepts a user ID.
export const Route = createFileRoute("/api/billing/webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        try {
          const config = stripeConfig();
          return await handleWebhook(request, config, async () => ({
            sql: await getSql(),
            transaction: withTransaction,
            stripe: stripeClient(config.key),
          }));
        } catch (error) {
          console.error(
            error instanceof StripeConfigError
              ? `Stripe webhook unavailable. ${error.message}`
              : "Stripe webhook synchronization failed. Check pending stripe_events.",
          );
          return new Response(null, { status: 503 });
        }
      },
    },
  },
});
