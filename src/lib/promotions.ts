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

export function phase(p: Promotion, now: number) {
  if (p.status === "ended") return "Ended";
  if (p.status === "ending") return "Cleanup pending";
  if (p.endsAt <= now) return "Expired";
  if (p.status === "pending") return "Sync pending";
  return p.startsAt > now ? "Scheduled" : "Active";
}
