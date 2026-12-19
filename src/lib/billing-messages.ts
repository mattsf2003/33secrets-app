import { usd, type PlanCode } from "./pricing.ts";
import { formatBillingDate } from "./billing-date.ts";
import type { CheckoutState } from "./checkout.ts";
import type { BillingSummary } from "./stripe-portal.server.ts";

export function billingLabels(live: boolean) {
  return live
    ? {
        checkout: "Secure checkout with Stripe",
        portal: "Opens the Stripe customer portal",
        admin: "Stripe Live",
        effect: "Changes affect real customer purchases.",
      }
    : {
        checkout: "Stripe sandbox · Test payments only",
        portal: "Opens the Stripe sandbox",
        admin: "Stripe Sandbox",
        effect:
          "Changes affect test subscriptions only. No real payments are processed.",
      };
}

export function paymentTerms(plan: PlanCode, amount: number, renewal: number) {
  const period = plan === "monthly" ? "month" : "year";
  return (
    usd(amount) +
    " due today. Renews automatically at " +
    usd(renewal) +
    " per " +
    period +
    " until canceled."
  );
}

export function checkoutMessage(state: CheckoutState) {
  const { live, paid, membership, paymentFailed } = state;
  if (membership === "active")
    return {
      title: "Welcome to 33 Secrets Unlimited",
      message:
        "Your membership is active. You now have unlimited access to your advisor." +
        (live ? "" : " This was a test payment. No real money was charged."),
    };
  if (paymentFailed && !paid)
    return {
      title: live ? "Payment unsuccessful" : "Test payment unsuccessful",
      message:
        "Stripe couldn’t complete this payment. Check your billing details in your account before trying again.",
    };
  if (membership === "inactive")
    return {
      title: "Membership ended",
      message:
        "This subscription no longer includes unlimited access. Return to your advisor to check your remaining free responses.",
    };
  if (membership === "overdue")
    return {
      title: "Payment overdue",
      message:
        "Update your payment method in Manage billing to restore your membership.",
    };
  if (membership === "paused")
    return {
      title: "Membership paused",
      message: "Check your account for billing details.",
    };
  if (paid)
    return {
      title: live ? "Payment received" : "Test payment received",
      message:
        "We’re finalizing your membership. You can return to your advisor without paying again.",
    };
  return {
    title: live ? "Confirming your payment" : "Confirming your test payment",
    message:
      "Stripe is still processing your payment. You can return to your advisor. Please don’t submit another payment.",
  };
}

export function membershipMessage(summary: BillingSummary): {
  title: string;
  timing?: string;
} {
  const { plan, status, endsAt, renewsAt, paidUntil } = summary;
  if (!plan) return { title: "View your billing history and payment methods." };
  const title = plan === "monthly" ? "Monthly membership" : "Annual membership";
  if (status === "past_due" || status === "unpaid")
    return {
      title: "Payment overdue. Update your payment method in Manage billing.",
    };
  if (status === "canceled" || status === "incomplete_expired")
    return {
      title:
        "Membership ended. You can still view your billing history and invoices.",
    };
  if (status === "paused") return { title: "Membership paused." };
  // Paid coverage can expire before Stripe confirms a scheduled cancellation.
  // Only a confirmed status above should say that the membership has ended.
  if (
    status === "active" &&
    paidUntil === null &&
    endsAt !== null &&
    endsAt * 1000 <= Date.now()
  )
    return { title: "Updating membership status…" };
  if (status === "active" && paidUntil) {
    if (endsAt)
      return {
        title: "Cancellation scheduled.",
        timing:
          "Your unlimited access continues until " +
          formatBillingDate(Math.min(endsAt, paidUntil)) +
          ".",
      };
    return renewsAt
      ? { title, timing: "Renews " + formatBillingDate(renewsAt) }
      : { title };
  }
  return { title: title + " · Awaiting payment confirmation" };
}

export const unknownPayment =
  "We couldn’t confirm your payment status. Check again before submitting another payment.";
export const portalUnavailable =
  "We couldn’t open billing management. Please try again shortly.";
