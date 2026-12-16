import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_ENV_REL_PATH } from "./with-app-env.mjs";

export function makeWorkspace(t, authEnabled) {
  const root = mkdtempSync(join(tmpdir(), "app-env-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (authEnabled !== undefined) {
    mkdirSync(join(root, ".grok"));
    writeFileSync(join(root, APP_ENV_REL_PATH), JSON.stringify({ VITE_AUTH_ENABLED: authEnabled }));
  }
  return root;
}
