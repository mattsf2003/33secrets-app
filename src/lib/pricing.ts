export const planCodes = ["monthly", "annual"] as const;
export type PlanCode = (typeof planCodes)[number];
export type Plan = { amount: number; enabled: boolean };
export type Pricing = Record<PlanCode, Plan>;
export type PublicPricing = Partial<Record<PlanCode, number>>;
export const minPrice = 50;
export const maxPrice = 99_999_999;

// Parse a decimal string directly to integer cents. Never round admin input.
export function parsePrice(value: string) {
  const match = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(value.trim());
  if (!match) return null;
  const cents =
    Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return cents >= minPrice && cents <= maxPrice ? cents : null;
}

const dollars = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});
export const usd = (cents: number) => dollars.format(cents / 100);

export function annualDetails(annual: number, monthly?: number) {
  const savings = monthly ? Math.max(0, monthly * 12 - annual) : 0;
  return {
    monthlyEquivalent: Math.round(annual / 12),
    savings,
    percent: monthly
      ? Math.min(99, Math.round((100 * savings) / (monthly * 12)))
      : 0,
  };
}

export function publicPricing(pricing: Pricing): PublicPricing {
  return Object.fromEntries(
    planCodes
      .filter((code) => pricing[code].enabled)
      .map((code) => [code, pricing[code].amount]),
  );
}
