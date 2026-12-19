import { checkoutIdPattern } from "../checkout.ts";

// Only these destinations can survive the sign-in or verification flow.
// Keep Stripe session IDs and promotion codes out of outgoing email.
export function verificationCallback(search: URLSearchParams) {
  const path = "/login?verification=complete";
  if (search.get("from") === "admin") return path + "&from=admin";
  const plan = search.get("plan");
  return plan === "monthly" || plan === "annual"
    ? path + "&plan=" + plan
    : path;
}

export function accountDestination(search: URLSearchParams, admin: boolean) {
  if (admin && search.get("from") === "admin") return "/admin";
  const checkout = search.get("checkout");
  if (checkout && checkoutIdPattern.test(checkout))
    return "/checkout?session_id=" + checkout;
  const plan = search.get("plan");
  return plan === "monthly" || plan === "annual" ? "/#plans-" + plan : "/";
}
