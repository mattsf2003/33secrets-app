import { parseArgs } from "node:util";
import { isMainModule, projectRoot } from "./with-app-env.mjs";
import { loadServerEnv } from "./server-env.mjs";
import {
  stripeClient,
  stripeCredentials,
  StripeConfigError,
} from "../src/lib/stripe-config.server.ts";
import { portalConfiguration } from "../src/lib/stripe-portal.server.ts";

// For live setup all credentials must be supplied by the release environment.
// The confirmation flag authorizes provisioning, never selects the mode.
export function portalSetupConfig(args, env) {
  const { values } = parseArgs({
    args,
    options: { "confirm-live": { type: "boolean" } },
  });
  const { key, mode } = stripeCredentials(env);
  if ((mode === "live") !== Boolean(values["confirm-live"]))
    throw new StripeConfigError(
      "Live portal setup requires STRIPE_MODE=live and --confirm-live together.",
    );
  return { key, mode };
}

async function setup() {
  const args = process.argv.slice(2);
  if (!args.length) loadServerEnv("development", projectRoot());
  const { key, mode } = portalSetupConfig(args, process.env);
  await portalConfiguration(stripeClient(key), mode, true);
  console.log(
    `33 Secrets ${mode} portal ready. Invoices, payment methods and end-of-period cancellation enabled.`,
  );
}

if (isMainModule(import.meta.url))
  setup().catch((error) => {
    console.error(
      "Stripe portal setup failed.",
      error instanceof StripeConfigError
        ? error.message
        : "Check credentials, flags and portal configuration.",
    );
    process.exitCode = 1;
  });
