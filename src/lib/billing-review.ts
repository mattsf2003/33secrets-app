import { planCodes, usd, type Pricing } from "./pricing.ts";
import { discountLabel, type Promotion, type Terms } from "./promotions.ts";

export type Review = {
  title: string;
  details: string[];
  effect: string;
  action: string;
};

export type PromotionChange =
  | ({ action: "create"; startsAt: number | null } & Omit<Terms, "startsAt">)
  | { action: "end"; id: string }
  | { action: "retry"; id: string };

// This acknowledgement protects against stale tabs. Authentication, permissions
// and the decision to use live credentials always remain server-side.
export const reviewHeader = "X-Billing-Review";
export function reviewedMode(live: boolean) {
  return live ? "live-confirmed" : "sandbox";
}

export function billingReviewError(request: Request, live: boolean) {
  if (
    request.method === "POST" &&
    request.headers.get(reviewHeader) !== reviewedMode(live)
  )
    return "Billing mode changed or confirmation is missing. Reload and review the changes again.";
}

export function pricingReview(current: Pricing, next: Pricing): Review {
  const details: string[] = [];
  for (const code of planCodes) {
    const old = current[code],
      plan = next[code];
    if (old.amount === plan.amount && old.enabled === plan.enabled) continue;
    const label = code === "monthly" ? "Monthly" : "Annual";
    const describe = (p: Pricing[typeof code]) =>
      usd(p.amount) + (p.enabled ? " · Offered" : " · Hidden");
    details.push(label + " · " + describe(old) + " → " + describe(plan));
  }
  if (!details.length)
    return {
      title: "Retry archiving old live prices?",
      details: ["Only prices no longer offered will be archived."],
      effect: "Current rates and existing subscriptions stay the same.",
      action: "Retry archive",
    };
  return {
    title: "Publish live pricing changes?",
    details,
    effect:
      (next.annual.enabled || next.monthly.enabled
        ? "These changes apply to new subscriptions."
        : "Both plans will be hidden. New customers won’t be able to subscribe.") +
      " Existing members keep their rates.",
    action: "Publish changes",
  };
}

export function promotionReview(
  change: PromotionChange,
  items: Promotion[],
  now: number,
): Review {
  const offer =
    change.action === "create" ? change : items.find((p) => p.id === change.id);
  if (!offer) throw new Error("Promotion unavailable");
  const ending =
    change.action === "end" || ("status" in offer && offer.status === "ending");
  const retry = change.action === "retry";
  const scheduled = offer.startsAt !== null && offer.startsAt > now;
  const action = retry
    ? "Retry sync"
    : ending
      ? "End promotion"
      : scheduled
        ? "Schedule promotion"
        : "Start promotion";
  const date = (at: number) =>
    new Date(at * 1000).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
  const plan = { both: "Both plans", monthly: "Monthly", annual: "Annual" }[
    offer.scope
  ];
  return {
    title: retry
      ? "Retry this live promotion sync?"
      : ending
        ? "End this live promotion?"
        : scheduled
          ? "Schedule this live promotion?"
          : "Start this live promotion?",
    details: [
      offer.name +
        " · " +
        (offer.code ? "Code " + offer.code : "Automatic sale"),
      discountLabel({ ...offer, startsAt: offer.startsAt ?? now }) +
        " · " +
        plan +
        " · " +
        (offer.duration === "once" ? "First payment" : "Every payment"),
      (scheduled && offer.startsAt
        ? "Starts " + date(offer.startsAt)
        : ending
          ? "Original offer"
          : "Starts immediately") +
        " · Ends " +
        date(offer.endsAt),
    ],
    effect: ending
      ? "This stops new uses of the offer. Existing members keep their discounts."
      : "Eligible customers can use this offer on new subscriptions." +
        (offer.duration === "forever"
          ? " Their discount continues on renewals after the offer ends."
          : " Renewals use the regular rate."),
    action,
  };
}
