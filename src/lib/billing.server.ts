import { getRequest } from "@tanstack/react-start/server";
import {
  assertSameSiteRequest,
  CrossSiteRequestError,
} from "./auth/isolation.server";
import { requireVerifiedEmail } from "./auth/verify.server";
import { getSql } from "./db";
import { resolveBillingCustomer } from "./stripe-customers.server";
import { requireBillingConfig, stripeClient } from "./stripe-config.server";

// Only the server chooses the operation. Checkout and portal handlers should
// use the returned IDs internally, never accept them from the browser.
export async function requireBillingUser() {
  assertSameSiteRequest();
  const request = getRequest();
  const origin = new URL(request.url).origin;
  const configured = new URL(process.env.BETTER_AUTH_URL!).origin;
  const local = (value: string) =>
    /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):808[01]$/.test(value);
  if (
    request.method !== "POST" ||
    request.headers.get("origin") !== origin ||
    (origin !== configured &&
      !(!process.env.VERCEL && local(origin) && local(configured)))
  )
    throw new CrossSiteRequestError();
  return requireVerifiedEmail();
}

export async function requireBillingCustomer(purpose: "checkout" | "portal") {
  const user = await requireBillingUser();
  const sql = await getSql();
  const config = await requireBillingConfig(sql);
  const stripe = stripeClient(config.key);
  const customerId = await resolveBillingCustomer(
    sql,
    stripe,
    user,
    purpose,
    config.mode,
  );
  return { userId: user.id, customerId, stripe, mode: config.mode };
}
