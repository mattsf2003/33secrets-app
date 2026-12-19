import { matchesStripeMode, type StripeMode } from "./stripe-config.server.ts";
import { z } from "zod";
import {
  planCodes,
  publicPricing,
  maxPrice,
  minPrice,
  type PlanCode,
  type Pricing,
  type PublicPricing,
} from "./pricing.ts";
import { getPricing, type Query } from "./pricing.server.ts";
import {
  codePattern,
  normalizeCode,
  offerFor,
  applies,
  type AdminPromotion,
  type Promotion,
  type Quote,
  type Terms,
} from "./promotions.ts";

export const promoCode = z
  .string()
  .max(64)
  .transform(normalizeCode)
  .pipe(z.string().regex(codePattern));
const timestamp = z.number().int().min(1).max(9999999999);
export const promotionRequest = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("create"),
      name: z.string().trim().min(1).max(40),
      code: promoCode.nullable(),
      scope: z.enum(["monthly", "annual", "both"]),
      duration: z.enum(["once", "forever"]),
      kind: z.enum(["percent", "fixed"]),
      value: z.number().int().positive().max(maxPrice),
      startsAt: timestamp.nullable(),
      endsAt: timestamp,
    })
    .strict(),
  z.object({ action: z.literal("end"), id: z.string().uuid() }).strict(),
  z.object({ action: z.literal("retry"), id: z.string().uuid() }).strict(),
]);
type Create = Extract<z.infer<typeof promotionRequest>, { action: "create" }>;
export class PromotionError extends Error {}
export const nowSeconds = () => Math.floor(Date.now() / 1000);
const columns = `id,name,code,scope,kind,value,duration,status,
  extract(epoch from starts_at)::double precision as "startsAt",
  extract(epoch from ends_at)::double precision as "endsAt"`;

export async function adminPromotions(sql: Query) {
  const catalog = await getPricing(sql);
  if (!catalog) throw new PromotionError("Set up pricing first.");
  const items = await sql.query<AdminPromotion>(`select ${columns},
 extract(epoch from stopped_at)::double precision as "stoppedAt" from subscription_promotions
 order by (status in ('pending','ending') or (status='published' and ends_at>now())) desc, created_at desc`);
  return { pricing: catalog.pricing, items, live: catalog.prices.monthly.live };
}

export function validDiscount(p: Terms, pricing: Pricing) {
  return planCodes.every(
    (plan) => !applies(p, plan) || !!offerFor(p, plan, pricing[plan].amount),
  );
}

async function requireAdmin(sql: Query, actor: string) {
  if (
    !(
      await sql.query(
        "select id from \"user\" where id=$1 and role='admin' for share",
        [actor],
      )
    ).length
  )
    throw new PromotionError("Administrator access required.");
}

// Serialize reservations with price publications. Conflicting campaigns are
// rejected before creating anything in Stripe, including simultaneous saves.
export async function reservePromotion(
  sql: Query,
  input: Create,
  actor: string,
  mode: StripeMode,
  now = nowSeconds(),
) {
  const start = input.startsAt ?? now;
  if (
    start >= input.endsAt ||
    input.endsAt <= now ||
    input.endsAt > now + 5 * 365 * 86400
  )
    throw new PromotionError(
      "Choose an end after the start, within the next five years.",
    );
  if (input.kind === "percent" && input.value > 99)
    throw new PromotionError("Enter a percentage from 1 to 99.");
  if (input.kind === "fixed" && input.value < minPrice)
    throw new PromotionError("Enter a discount of at least $0.50.");
  await sql.query(
    "select code from subscription_plans order by code for update",
  );
  await requireAdmin(sql, actor);
  const catalog = await getPricing(sql);
  if (!catalog || !matchesStripeMode(mode, catalog.prices.monthly.live))
    throw new PromotionError("Set up Stripe pricing first.");
  if (!validDiscount({ ...input, startsAt: start }, catalog.pricing))
    throw new PromotionError(
      "The discount must save at least one cent and leave at least $0.50 on each eligible plan.",
    );
  const conflicts = await sql.query(
    `select id from subscription_promotions where ends_at>to_timestamp($1) and
 ((code=$2 and status<>'ended') or
 ($2 is null and code is null and status in ('pending','published') and
  starts_at<to_timestamp($3) and ends_at>to_timestamp($4) and
  (scope='both' or $5='both' or scope=$5))) limit 1`,
    [now, input.code, input.endsAt, start, input.scope],
  );
  if (conflicts.length)
    throw new PromotionError(
      input.code
        ? "That code is already in use."
        : "An automatic sale already covers this plan during those dates.",
    );
  const id = crypto.randomUUID();
  await sql.query(
    `insert into subscription_promotions
 (id,name,code,scope,kind,value,duration,starts_at,ends_at,created_by)
 values ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8),to_timestamp($9),$10)`,
    [
      id,
      input.name,
      input.code,
      input.scope,
      input.kind,
      input.value,
      input.duration,
      start,
      input.endsAt,
      actor,
    ],
  );
  return id;
}

export async function stopPromotion(sql: Query, id: string, actor: string) {
  await requireAdmin(sql, actor);
  await sql.query(
    `update subscription_promotions set status='ending',stopped_by=$2,stopped_at=now()
 where id=$1 and status in ('published','pending')`,
    [id, actor],
  );
}

type Sync = (
  p: Promotion,
) => Promise<{ coupon: string; promotionCode: string | null } | null>;
// The reservation or stop is already committed. Lock just this campaign
// during sync so retries and early stops cannot race each other.
export async function syncPromotion(
  sql: Query,
  id: string,
  actor: string,
  sync: Sync,
) {
  const [p] = await sql.query<Promotion>(
    `select ${columns} from subscription_promotions where id=$1 for update`,
    [id],
  );
  if (!p) throw new PromotionError("Promotion not found.");
  if (p.status === "ended" || p.status === "published") return;
  if (p.status === "pending" && p.endsAt <= nowSeconds())
    throw new PromotionError("That offer has expired.");
  const refs = await sync(p);
  await requireAdmin(sql, actor);
  if (p.status === "pending" && refs) {
    await sql.query(
      `update subscription_promotions set status='published',stripe_coupon_id=$2,
 stripe_promotion_code_id=$3 where id=$1`,
      [id, refs.coupon, refs.promotionCode],
    );
  } else if (p.status === "ending" && !refs) {
    await sql.query(
      "update subscription_promotions set status='ended' where id=$1",
      [id],
    );
  } else throw new Error("Unexpected Stripe sync result");
}

export async function checkPromotionPrices(sql: Query, pricing: Pricing) {
  const rows =
    await sql.query<Promotion>(`select ${columns} from subscription_promotions where
 status in ('published','pending') and ends_at>now()`);
  if (rows.some((p) => !validDiscount(p, pricing)))
    throw new PromotionError(
      "A current or scheduled discount is too large for these prices. End the promotion or adjust the prices.",
    );
}

type Candidate = Promotion & { coupon: string; promotionCode: string | null };
// Keep Stripe references server-side for Checkout. The caller must re-resolve
// the offer at purchase time, never accept a discount or amount from the client.
export function resolveOffers(
  plans: PublicPricing,
  rows: Candidate[],
  code: string | null,
  now: number,
) {
  const quote: Quote = { ...plans };
  const selected: Partial<Record<PlanCode, Candidate>> = {};
  let eligible = false;
  let next = Infinity;
  for (const p of rows) {
    if (
      p.status !== "published" ||
      p.endsAt <= now ||
      (p.code !== null && p.code !== code)
    )
      continue;
    if (p.startsAt > now) {
      if (!p.code) next = Math.min(next, p.startsAt);
      continue;
    }
    for (const plan of planCodes) {
      const price = plans[plan];
      if (!price) continue;
      const offer = offerFor(p, plan, price);
      if (!offer) continue;
      if (p.code) eligible = true;
      next = Math.min(next, p.endsAt);
      const prior = quote.offers?.[plan];
      if (prior && prior.amount < offer.amount) continue;
      if (prior?.amount === offer.amount) {
        // At equal first payments, favor renewal savings, then the public sale.
        if (prior.duration !== offer.duration) {
          if (prior.duration === "forever") continue;
        } else if (!prior.byCode) continue;
      }
      (quote.offers ??= {})[plan] = offer;
      selected[plan] = p;
    }
  }
  if (code)
    quote.codeStatus = Object.values(selected).some((p) => p.code === code)
      ? "applied"
      : eligible
        ? "better-sale"
        : "invalid";
  if (Number.isFinite(next)) quote.refreshAfter = next - now;
  return { quote, selected };
}

export async function resolveCatalog(sql: Query, code: string | null) {
  const catalog = await getPricing(sql);
  if (!catalog) throw new Error("Missing prices");
  const now = nowSeconds();
  const rows = await sql.query<Candidate>(
    `select ${columns},stripe_coupon_id as coupon,stripe_promotion_code_id as "promotionCode"
 from subscription_promotions where status='published' and ends_at>to_timestamp($1)
 and (code is null or code=$2) and starts_at<=to_timestamp($1)+interval '60 seconds'`,
    [now, code],
  );
  return {
    catalog,
    ...resolveOffers(publicPricing(catalog.pricing), rows, code, now),
  };
}

export async function getQuote(sql: Query, code: string | null) {
  return (await resolveCatalog(sql, code)).quote;
}
