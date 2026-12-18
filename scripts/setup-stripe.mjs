import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import Stripe from "stripe";
import { isMainModule, projectRoot } from "./with-app-env.mjs";
import { getPostgresPool } from "../src/lib/postgres.server.mjs";
import { getPricing, publishPricing } from "../src/lib/pricing.server.ts";
import { preparePrices } from "../src/lib/stripe-pricing.server.ts";
import { planCodes, usd } from "../src/lib/pricing.ts";

const startingPrices = {
  monthly: { amount: 9700, enabled: true },
  annual: { amount: 91200, enabled: true },
};

class SetupError extends Error {}

function localFile(name) {
  const path = join(projectRoot(), name);
  return existsSync(path) ? parseEnv(readFileSync(path, "utf8")) : {};
}

// Never merge a staging or production DATABASE_URL with development defaults.
// In particular, Vite's normal env loading would silently fall back to .env.
export function setupConfig(args, env, read = localFile) {
  const { values } = parseArgs({
    args,
    options: {
      target: { type: "string" },
      "confirm-live": { type: "boolean" },
      "use-dev-sandbox": { type: "boolean" },
      "on-deploy": { type: "boolean" },
    },
  });
  const deploy = values["on-deploy"];
  const share = values["use-dev-sandbox"];
  let target = values.target ?? "development";
  let confirmed = values["confirm-live"];
  if (deploy) {
    if (args.length !== 1) throw new SetupError("Use --on-deploy alone.");
    const optIn = env.STRIPE_SETUP_ON_DEPLOY?.trim();
    if (!optIn) return null;
    if (optIn === "staging" && env.VERCEL_ENV === "preview") {
      target = "staging";
    } else if (optIn === "production-live" && env.VERCEL_ENV === "production") {
      target = "production";
      confirmed = true;
    } else {
      throw new SetupError("STRIPE_SETUP_ON_DEPLOY does not match VERCEL_ENV.");
    }
  }
  if (!["development", "staging", "production"].includes(target))
    throw new SetupError(
      "Choose development, staging or production with --target.",
    );
  const live = target === "production";
  if (live !== Boolean(confirmed))
    throw new SetupError("Only --target production requires --confirm-live.");
  if (share && target !== "staging")
    throw new SetupError("--use-dev-sandbox is only for local staging setup.");
  if (
    env.VERCEL_ENV &&
    env.VERCEL_ENV !== (target === "staging" ? "preview" : target)
  )
    throw new SetupError("Target conflicts with VERCEL_ENV.");

  const development = () => ({
    ...read(".env"),
    ...read(".env.local"),
    ...read(".env.development"),
    ...read(".env.development.local"),
  });
  let source = env;
  if (!deploy && target === "development") {
    source = { ...development(), ...env };
  } else if (!deploy && target === "staging") {
    source = read(".env.staging.local");
    if (share) {
      if (source.STRIPE_SECRET_KEY || source.VITE_STRIPE_PUBLISHABLE_KEY)
        throw new SetupError(
          "Staging has its own Stripe keys. Omit --use-dev-sandbox.",
        );
      const { STRIPE_SECRET_KEY, VITE_STRIPE_PUBLISHABLE_KEY } = development();
      source = { ...source, STRIPE_SECRET_KEY, VITE_STRIPE_PUBLISHABLE_KEY };
    }
  }
  const url = source.DATABASE_URL?.trim();
  const key = source.STRIPE_SECRET_KEY?.trim();
  const publishable = source.VITE_STRIPE_PUBLISHABLE_KEY?.trim();
  if (!url) throw new SetupError("Missing DATABASE_URL for " + target + ".");
  const mode = live ? "live" : "test";
  if (
    !key?.startsWith(`sk_${mode}_`) ||
    (publishable && !publishable.startsWith(`pk_${mode}_`))
  )
    throw new SetupError(`Expected Stripe ${mode} keys for ${target}.`);
  return { target, url, key };
}

const rows = (client) => ({
  query: async (text, params) => (await client.query(text, params)).rows,
});

export async function initializeCatalog(pool, stripe, target) {
  const sql = rows(pool);
  const current = await getPricing(sql);
  if (!current) {
    // The join in getPricing also returns null for two archived references.
    // Only a pristine migration 0005 catalog may be initialized.
    const plans = await sql.query(`
      SELECT code FROM subscription_plans
      WHERE revision=0 AND current_price_id IS NULL AND enabled
        AND NOT EXISTS (SELECT 1 FROM subscription_prices)`);
    if (!planCodes.every((code) => plans.some((plan) => plan.code === code)))
      throw new SetupError(
        "Incomplete catalog. Check migration 0005 and price history.",
      );
  }
  const selected = current?.pricing ?? startingPrices;
  const prices = await preparePrices(stripe, current, selected, target);
  if (current) return { created: false, catalog: current };

  // Stripe calls stay outside the transaction. A failed commit can reuse
  // the same lookup keys. publishPricing locks the plans and checks revision 0.
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const tx = rows(client);
    await publishPricing(tx, 0, selected, prices, null);
    const catalog = await getPricing(tx);
    if (
      !catalog ||
      catalog.revision !== 1 ||
      planCodes.some(
        (code) =>
          catalog.prices[code].id !== prices[code].id ||
          catalog.prices[code].live !== prices[code].live ||
          catalog.prices[code].product !== prices[code].product ||
          catalog.pricing[code].amount !== selected[code].amount ||
          !catalog.pricing[code].enabled,
      )
    )
      throw new SetupError("Catalog verification failed.");
    await client.query("COMMIT");
    return { created: true, catalog };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function setup() {
  const config = setupConfig(process.argv.slice(2), process.env);
  if (!config) return console.log("[stripe] Deployment setup disabled.");
  const { target, url, key } = config;
  const stripe = new Stripe(key, { timeout: 10000, maxNetworkRetries: 1 });
  const pool = getPostgresPool(url);
  try {
    const { created, catalog } = await initializeCatalog(pool, stripe, target);
    console.log(
      `[stripe] ${target} (${catalog.prices.monthly.live ? "live" : "sandbox"}).`,
      created
        ? "Published both plans."
        : "Verified existing plans. No changes.",
      `Revision ${catalog.revision}.`,
      ...planCodes.map(
        (code) =>
          `${code} ${usd(catalog.pricing[code].amount)}${catalog.pricing[code].enabled ? "" : " (disabled)"}`,
      ),
    );
  } finally {
    await pool.end();
  }
}

if (isMainModule(import.meta.url))
  setup().catch((error) => {
    // Raw driver, Stripe and CLI errors may contain credentials.
    console.error(
      "[stripe] Setup failed.",
      error instanceof SetupError ? error.message : (error.code ?? error.name),
    );
    process.exitCode = 1;
  });
