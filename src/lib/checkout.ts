import type { PlanCode } from "./pricing";
import type { Quote } from "./promotions";

// Shared by the sign-in redirect, checkout page and server request schema.
// The server also checks mode, ownership and the actual Stripe session.
export const checkoutIdPattern = /^cs_(?:test|live)_[A-Za-z0-9]{1,247}$/;

export type BillingQuote = Quote & { live: boolean };

// This compares the terms the customer saw. The server always computes the
// actual price and discount independently.
export function displayedTerms(quote: BillingQuote, plan: PlanCode) {
  const offer = quote.offers?.[plan];
  return JSON.stringify([
    quote.live,
    quote[plan],
    offer?.amount,
    offer?.duration,
    offer?.endsAt,
    offer?.byCode,
  ]);
}

export type CheckoutState = {
  live: boolean;
  plan: PlanCode;
  amount: number;
  renewal: number;
  expiresAt: number;
  status: "open" | "expired" | "complete";
  paid: boolean;
  membership?: "pending" | "active" | "inactive" | "paused" | "overdue";
  paymentFailed?: boolean;
  clientSecret?: string;
  publishableKey?: string;
};
