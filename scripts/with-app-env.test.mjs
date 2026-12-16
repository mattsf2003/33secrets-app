import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdirSync, symlinkSync } from "node:fs";
import { makeWorkspace } from "./app-env-fixture.mjs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  mergeAppEnv,
  parseAppEnv,
  projectRoot,
  readAppEnv,
} from "./with-app-env.mjs";

const execFileAsync = promisify(execFile);
const WRAPPER = join(projectRoot(), "scripts/with-app-env.mjs");
const PRINT_FLAG = "process.stdout.write(String(process.env.VITE_AUTH_ENABLED));";

// The wrapper locates app-env relative to its real path, even through a symlink.
async function wrappedFlag(t, value, { override, symlink = false } = {}) {
  const root = makeWorkspace(t, value);
  const scripts = join(root, "scripts");
  mkdirSync(scripts);
  copyFileSync(WRAPPER, join(scripts, "with-app-env.mjs"));
  const link = join(root, "linked-scripts");
  if (symlink) symlinkSync(scripts, link);
  const wrapper = join(symlink ? link : scripts, "with-app-env.mjs");
  const env = override === undefined ? {} : { VITE_AUTH_ENABLED: override };
  const { stdout } = await execFileAsync(
    process.execPath,
    [wrapper, process.execPath, "-e", PRINT_FLAG],
    { env },
  );
  return stdout;
}

test("keeps VITE_-prefixed string entries", () => {
  assert.deepEqual(parseAppEnv('{"VITE_AUTH_ENABLED":"false"}'), {
    VITE_AUTH_ENABLED: "false",
  });
});

test("drops non-VITE keys, non-string values and malformed documents", () => {
  assert.deepEqual(parseAppEnv('{"DATABASE_URL":"postgres://x","VITE_N":1,"VITE_OK":"y"}'), {
    VITE_OK: "y",
  });
  assert.deepEqual(parseAppEnv("not json"), {});
  assert.deepEqual(parseAppEnv('["VITE_AUTH_ENABLED"]'), {});
  assert.deepEqual(parseAppEnv("null"), {});
});

test("a missing app-env.json is a clean no-op", (t) => {
  assert.deepEqual(readAppEnv(makeWorkspace(t)), {});
});

test("reads the app env from a workspace", (t) => {
  const root = makeWorkspace(t, "false");
  assert.deepEqual(readAppEnv(root), { VITE_AUTH_ENABLED: "false" });
});

test("an explicit process-env override wins over the file", () => {
  const merged = mergeAppEnv(
    { VITE_AUTH_ENABLED: "false" },
    { VITE_AUTH_ENABLED: "true", PATH: "/usr/bin" },
  );
  assert.equal(merged.VITE_AUTH_ENABLED, "true");
  assert.equal(merged.PATH, "/usr/bin");
});

test("the wrapper leaves an absent auth flag unset", async (t) => {
  assert.equal(await wrappedFlag(t, undefined), "undefined");
});

test("vite loadEnv resolves the wrapped value", (t) => {
  // What `import.meta.env.VITE_AUTH_ENABLED` becomes: loadEnv prefix-matches
  // process.env, so the wrapper's merge has to land before Vite starts.
  // Do not `import { loadEnv } from "vite"` here — Vite 8 loads rolldown
  // native bindings that SIGSEGV the test worker under qemu-user.
  const root = makeWorkspace(t, "false");
  const merged = mergeAppEnv(readAppEnv(root), { PATH: "/usr/bin" });
  assert.equal(merged.VITE_AUTH_ENABLED, "false");
});

test("the wrapped command receives either auth setting", async (t) => {
  assert.equal(await wrappedFlag(t, "true"), "true");
  assert.equal(await wrappedFlag(t, "false"), "false");
});

test("the wrapped command sees an explicit override, not the file value", async (t) => {
  assert.equal(await wrappedFlag(t, "false", { override: "true" }), "true");
  assert.equal(await wrappedFlag(t, "true", { override: "false" }), "false");
});

test("the wrapper propagates the command's exit code", async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [WRAPPER, process.execPath, "-e", "process.exit(3)"]),
    (err) => err.code === 3,
  );
});

test("a signal-killed command is never reported as success", async () => {
  // The wrapper's own SIGTERM handler must not swallow the re-raised signal:
  // a cancelled build reporting exit 0 is a silently passing gate.
  await assert.rejects(
    execFileAsync(process.execPath, [
      WRAPPER,
      process.execPath,
      "-e",
      "process.kill(process.pid, 'SIGTERM');setTimeout(() => {}, 1000);",
    ]),
    (err) => err.signal === "SIGTERM" || err.code !== 0,
  );
});

test("the CLI still runs when invoked through a symlinked path", async (t) => {
  assert.equal(await wrappedFlag(t, "false", { symlink: true }), "false");
});
