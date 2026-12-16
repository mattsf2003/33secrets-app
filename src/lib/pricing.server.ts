import { z } from "zod";
import type { Sql } from "./db";
import {
  minPrice,
  maxPrice,
  planCodes,
  type PlanCode,
  type Pricing,
} from "./pricing.ts";

const plan = z
  .object({
    amount: z.number().int().min(minPrice).max(maxPrice),
    enabled: z.boolean(),
  })
  .strict();
export const pricingChange = z
  .object({
    revision: z.number().int().nonnegative(),
    monthly: plan,
    annual: plan,
  })
  .strict();

export type Query = Pick<Sql, "query">;
export type PriceRef = {
  id: string;
  product: string;
  amount: number;
  live: boolean;
};
export type Snapshot = {
  revision: number;
  pricing: Pricing;
  prices: Record<PlanCode, PriceRef>;
  updatedAt: string;
  updatedBy: string | null;
};

export class StalePricing extends Error {}

export async function getPricing(sql: Query): Promise<Snapshot | null> {
  const rows = await sql.query<
    PriceRef & {
      code: PlanCode;
      revision: number;
      enabled: boolean;
      updatedAt: string;
      updatedBy: string | null;
    }
  >(`
    SELECT p.code,p.revision,p.enabled,p.updated_at AS "updatedAt",u.name AS "updatedBy",
      v.amount_cents AS amount,v.stripe_product_id AS product,v.stripe_price_id AS id,v.livemode AS live
    FROM subscription_plans p JOIN subscription_prices v ON v.stripe_price_id=p.current_price_id
    LEFT JOIN "user" u ON u.id=p.updated_by
    WHERE v.archived_at IS NULL ORDER BY p.code`);
  if (!rows.length) return null;
  const [annual, monthly] = rows;
  if (
    rows.length !== 2 ||
    annual.revision !== monthly.revision ||
    annual.product !== monthly.product ||
    annual.live !== monthly.live
  )
    throw new Error("Inconsistent subscription catalog");
  const { revision, updatedAt, updatedBy } = annual;
  return {
    revision,
    updatedAt,
    updatedBy,
    pricing: {
      annual: { amount: annual.amount, enabled: annual.enabled },
      monthly: { amount: monthly.amount, enabled: monthly.enabled },
    },
    prices: { annual, monthly },
  };
}

// Called in a short transaction after Stripe confirms both prices. Even if an
// admin lost access during the Stripe call, the published catalog stays intact.
export async function publishPricing(
  sql: Query,
  revision: number,
  pricing: Pricing,
  prices: Record<PlanCode, PriceRef>,
  actor: string | null,
) {
  const rows = await sql.query<{
    revision: number;
    current_price_id: string | null;
  }>(
    "SELECT revision,current_price_id FROM subscription_plans ORDER BY code FOR UPDATE",
  );
  if (rows.length !== 2 || rows.some((row) => row.revision !== revision))
    throw new StalePricing();
  if (actor === null) {
    if (revision !== 0 || rows.some((row) => row.current_price_id))
      throw new StalePricing();
  } else {
    const admins = await sql.query(
      `SELECT id FROM "user" WHERE id=$1 AND role='admin' FOR SHARE`,
      [actor],
    );
    if (!admins.length) throw new StalePricing();
  }
  for (const code of planCodes) {
    const price = prices[code];
    if (
      price.amount !== pricing[code].amount ||
      price.product !== prices.monthly.product ||
      price.live !== prices.monthly.live
    )
      throw new Error("Unexpected Stripe price");
    if (!rows.some((row) => row.current_price_id === price.id)) {
      await sql.query(
        `INSERT INTO subscription_prices
        (stripe_price_id,plan_code,stripe_product_id,livemode,currency,amount_cents,created_by)
        VALUES ($1,$2,$3,$4,'usd',$5,$6)`,
        [price.id, code, price.product, price.live, price.amount, actor],
      );
    }
    await sql.query(
      `UPDATE subscription_plans SET current_price_id=$1,enabled=$2,
      revision=revision+1,updated_at=now(),updated_by=$3 WHERE code=$4`,
      [price.id, pricing[code].enabled, actor, code],
    );
  }
}

export async function adminPricing(sql: Query) {
  const catalog = await getPricing(sql);
  if (!catalog) return null;
  const history = await sql.query<{
    code: PlanCode;
    amount: number;
    createdAt: string;
    archived: boolean;
  }>(`
    SELECT v.plan_code AS code,v.amount_cents AS amount,v.created_at AS "createdAt",
      v.archived_at IS NOT NULL AS archived
    FROM subscription_prices v JOIN subscription_plans p ON p.code=v.plan_code
    WHERE p.current_price_id<>v.stripe_price_id
    ORDER BY v.created_at DESC LIMIT 10`);
  const { pricing, revision, updatedAt, updatedBy } = catalog;
  return {
    pricing,
    revision,
    updatedAt,
    updatedBy,
    history,
    live: catalog.prices.monthly.live,
  };
}
