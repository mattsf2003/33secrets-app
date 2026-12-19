import { projectRoot } from "./with-app-env.mjs";
import { loadServerEnv } from "./server-env.mjs";
import {
  requireRuntimeMode,
  stripeClient,
  stripeCredentials,
} from "../src/lib/stripe-config.server.ts";
import { portalConfiguration } from "../src/lib/stripe-portal.server.ts";

loadServerEnv("development", projectRoot());
try {
  const { key, mode } = stripeCredentials();
  requireRuntimeMode(mode);
  await portalConfiguration(stripeClient(key), true);
  console.log(
    "33 Secrets sandbox portal ready. Invoices, payment methods and end-of-period cancellation enabled.",
  );
} catch (error) {
  console.error(
    "Sandbox portal setup failed. Check the sandbox key and portal configuration.",
    error.code ?? error.name,
    error.param ?? "",
  );
  process.exitCode = 1;
}
