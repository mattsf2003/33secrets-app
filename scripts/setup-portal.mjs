import { projectRoot } from "./with-app-env.mjs";
import { loadServerEnv } from "./server-env.mjs";
import { sandboxClient } from "../src/lib/stripe-pricing.server.ts";
import { portalConfiguration } from "../src/lib/stripe-portal.server.ts";

loadServerEnv("development", projectRoot());
try {
  await portalConfiguration(sandboxClient(), true);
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
