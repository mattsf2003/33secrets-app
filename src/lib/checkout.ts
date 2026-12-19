import type { PlanCode } from "./pricing";
import type { Quote } from "./promotions";

// This compares the terms the customer saw. The server always computes the
// actual price and discount independently.
export function displayedTerms(quote: Quote, plan: PlanCode) {
  const offer = quote.offers?.[plan];
  return JSON.stringify([
    quote[plan],
    offer?.amount,
    offer?.duration,
    offer?.endsAt,
    offer?.byCode,
  ]);
}

export type CheckoutState = {
  plan: PlanCode;
  amount: number;
  renewal: number;
  expiresAt: number;
  status: "open" | "expired" | "complete";
  paid: boolean;
  membership?: "pending" | "active" | "inactive";
  clientSecret?: string;
  publishableKey?: string;
};
