import { createFileRoute } from "@tanstack/react-router";
import { requireBillingUser } from "@/lib/billing.server";
import {
  EmailVerificationRequired,
  UnauthorizedError,
} from "@/lib/auth/verify.server";
import { CrossSiteRequestError } from "@/lib/auth/isolation.server";
import { getSql } from "@/lib/db";
import { requireBillingConfig, stripeClient } from "@/lib/stripe-config.server";
import { resolveBillingCustomer } from "@/lib/stripe-customers.server";
import {
  checkAccount,
  checkoutOffer,
  CheckoutError,
  checkoutRequest,
  checkoutStatus,
  startCheckout,
} from "@/lib/checkout.server";

function reply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
  });
}

async function handle({ request }: { request: Request }) {
  try {
    const user = await requireBillingUser();
    const origin = new URL(request.url).origin;
    if (
      request.headers.get("content-type")?.split(";")[0] !== "application/json"
    )
      return reply({ error: "Expected JSON." }, 415);
    const parsed = checkoutRequest.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success)
      return reply({ error: "Invalid checkout request." }, 400);
    const sql = await getSql();
    const config = await requireBillingConfig(sql);
    const stripe = stripeClient(config.key);
    const data = parsed.data;
    if (data.action === "status") {
      const state = await checkoutStatus(
        sql,
        stripe,
        user.id,
        data.sessionId,
        config.mode,
      );
      // Use the same server-validated pair, even after a deployment change.
      return reply(
        state.status === "open"
          ? { ...state, publishableKey: config.publishableKey }
          : state,
      );
    }
    await checkAccount(sql, user.id);
    // A forged selection or stale paywall must not create a Stripe customer.
    await checkoutOffer(sql, data, config.mode);
    const customer = await resolveBillingCustomer(
      sql,
      stripe,
      user,
      "checkout",
      config.mode,
    );
    const sessionId = await startCheckout(
      sql,
      stripe,
      customer,
      data,
      origin,
      config.mode,
    );
    return reply({ sessionId });
  } catch (error) {
    if (error instanceof EmailVerificationRequired)
      return reply({ error: "Verify your email before checkout." }, 403);
    if (error instanceof UnauthorizedError)
      return reply({ error: "Sign in again to continue." }, 401);
    if (error instanceof CrossSiteRequestError)
      return reply({ error: "Invalid checkout origin." }, 403);
    if (error instanceof CheckoutError)
      return reply({ error: error.message }, 409);
    // Never log Stripe response bodies or session secrets.
    console.error(
      "Checkout unavailable",
      error instanceof Error ? error.name : "unknown",
    );
    return reply(
      { error: "Couldn’t reach checkout. Try again in a moment." },
      503,
    );
  }
}
export const Route = createFileRoute("/api/billing/checkout")({
  server: { handlers: { POST: handle } },
});
