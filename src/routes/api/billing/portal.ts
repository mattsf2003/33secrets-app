import { requireBillingConfig } from "@/lib/stripe-config.server";
import { createFileRoute } from "@tanstack/react-router";
import { requireBillingCustomer } from "@/lib/billing.server";
import {
  requireVerifiedEmail,
  EmailVerificationRequired,
  UnauthorizedError,
} from "@/lib/auth/verify.server";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "@/lib/auth/isolation.server";
import { getSql } from "@/lib/db";
import {
  billingSummary,
  createPortalSession,
} from "@/lib/stripe-portal.server";

function reply(data: unknown, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      Vary: "Cookie",
      "Referrer-Policy": "no-referrer",
    },
  });
}

async function handle({ request }: { request: Request }) {
  try {
    assertSameSiteRequest();
    const url = new URL(request.url);
    if (url.search || (request.method === "POST" && (await request.text())))
      return reply({ error: "Unexpected billing parameters." }, 400);
    if (request.method === "GET") {
      const user = await requireVerifiedEmail();
      const sql = await getSql();
      const { mode } = await requireBillingConfig(sql);
      return reply(await billingSummary(sql, user.id, mode));
    }
    const { stripe, customerId, mode } = await requireBillingCustomer("portal");
    return reply({
      url: await createPortalSession(stripe, customerId, url.origin, mode),
    });
  } catch (error) {
    if (error instanceof EmailVerificationRequired)
      return reply({ error: "Verify your email to manage billing." }, 403);
    if (error instanceof UnauthorizedError)
      return reply({ error: "Sign in again to manage billing." }, 401);
    if (error instanceof CrossSiteRequestError)
      return reply({ error: "Invalid billing origin." }, 403);
    // The Stripe session URL grants access to billing. Never log it or the response.
    return reply(
      { error: "Billing is unavailable. Please try again later." },
      503,
    );
  }
}
export const Route = createFileRoute("/api/billing/portal")({
  server: { handlers: { GET: handle, POST: handle } },
});
