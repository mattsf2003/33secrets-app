import { projectRoot } from "./with-app-env.mjs";
import { loadServerEnv } from "./server-env.mjs";
import { getPostgresPool } from "../src/lib/postgres.server.mjs";
import { getPricing, publishPricing } from "../src/lib/pricing.server.ts";
import {
  preparePrices,
  sandboxClient,
} from "../src/lib/stripe-pricing.server.ts";
import { usd } from "../src/lib/pricing.ts";

loadServerEnv("development", projectRoot());
const startingPrices = {
  monthly: { amount: 2495, enabled: true },
  annual: { amount: 20340, enabled: true },
};

async function setup() {
  const stripe = sandboxClient();
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("missing_database");
  const pool = getPostgresPool(url);
  try {
    const sql = {
      query: async (text, params) => (await pool.query(text, params)).rows,
    };
    const current = await getPricing(sql);
    const selected = current?.pricing ?? startingPrices;
    const prices = await preparePrices(stripe, current, selected);
    if (!current) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await publishPricing(
          {
            query: async (text, params) =>
              (await client.query(text, params)).rows,
          },
          0,
          selected,
          prices,
          null,
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }
    console.log(
      "Verified Stripe sandbox: 33 Secrets Unlimited.",
      usd(prices.monthly.amount),
      "monthly,",
      usd(prices.annual.amount),
      "annually.",
    );
    console.log(
      current
        ? "Already set up. No pricing changes."
        : "Published the initial plans.",
    );
  } finally {
    await pool.end();
  }
}
setup().catch((error) => {
  console.error(
    "Sandbox setup failed. Check STRIPE_SECRET_KEY, DATABASE_URL and migration 0005.",
    error.code ?? error.name,
  );
  process.exitCode = 1;
});
