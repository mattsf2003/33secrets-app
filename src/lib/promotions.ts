import { minPrice, usd, type PlanCode, type PublicPricing } from "./pricing.ts";

export type Terms = {
  name: string;
  code: string | null;
  scope: PlanCode | "both";
  kind: "percent" | "fixed";
  value: number;
  duration: "once" | "forever";
  startsAt: number;
  endsAt: number;
};
export type Promotion = Terms & {
  id: string;
  status: "pending" | "published" | "ending" | "ended";
};
export type AdminPromotion = Promotion & { stoppedAt: number | null };
export type Offer = Pick<Terms, "name" | "endsAt" | "duration"> & {
  amount: number;
  discount: string;
  byCode: boolean;
};
export type Offers = Partial<Record<PlanCode, Offer>>;
export type Quote = PublicPricing & {
  offers?: Offers;
  codeStatus?: "applied" | "better-sale" | "invalid";
  refreshAfter?: number;
};

export const codePattern = /^[A-Z0-9][A-Z0-9-]{2,31}$/;
export const normalizeCode = (value: string) => value.trim().toUpperCase();
export const discountLabel = (p: Terms) =>
  (p.kind === "fixed" ? usd(p.value) : p.value + "%") + " off";
export const applies = (p: Terms, plan: PlanCode) =>
  p.scope === "both" || p.scope === plan;

export function offerFor(
  p: Terms,
  plan: PlanCode,
  price: number,
): Offer | undefined {
  if (!applies(p, plan)) return;
  const discount =
    p.kind === "percent" ? Math.round((price * p.value) / 100) : p.value;
  const amount = price - discount;
  if (discount <= 0 || amount < minPrice) return;
  return {
    name: p.name,
    endsAt: p.endsAt,
    duration: p.duration,
    amount,
    discount: discountLabel(p),
    byCode: p.code !== null,
  };
}

export function promotionTimeline(p: AdminPromotion, now: number) {
  const { startsAt, endsAt, stoppedAt } = p;
  const scheduled = [
    { label: "Scheduled start", at: startsAt },
    { label: "Scheduled end", at: endsAt },
  ];
  const started = { label: "Started", at: startsAt };
  const ends = { label: "Ends", at: endsAt };
  // A stop request hides the offer immediately, even if Stripe cleanup fails.
  if (p.status === "ending") {
    const dates =
      stoppedAt == null
        ? scheduled
        : [{ label: "Stop requested", at: stoppedAt }, ...scheduled];
    return { label: "Cleanup pending", past: false, dates };
  }
  if (p.status === "ended") {
    if (stoppedAt == null)
      return { label: "Ended", past: true, dates: scheduled };
    if (stoppedAt < startsAt)
      return {
        label: "Canceled before start",
        past: true,
        dates: [{ label: "Canceled", at: stoppedAt }, ...scheduled],
      };
    if (stoppedAt < endsAt)
      return {
        label: "Ended early",
        past: true,
        dates: [
          started,
          { label: "Ended", at: stoppedAt },
          { label: "Originally scheduled to end", at: endsAt },
        ],
      };
  }
  if (endsAt <= now || p.status === "ended")
    return {
      label: "Expired",
      past: true,
      dates: [
        p.status === "pending" ? scheduled[0] : started,
        { label: "Expired", at: endsAt },
      ],
    };
  if (p.status === "pending")
    return { label: "Sync pending", past: false, dates: scheduled };
  return startsAt > now
    ? {
        label: "Scheduled",
        past: false,
        dates: [{ label: "Starts", at: startsAt }, ends],
      }
    : { label: "Active", past: false, dates: [started, ends] };
}
