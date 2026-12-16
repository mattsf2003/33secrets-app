// Optional upstream checks. Run npm run test:grok-docs in a complete Grok workspace.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseBrandCheckArgs } from "./brand-check.mjs";
import { checkBrandDoc } from "./brand-doc-checks.mjs";
import { parseWriteAtomicArgs, stagingError } from "./write-atomic.mjs";

const skillDir = join(import.meta.dirname, "../.grok/skills/og");

checkBrandDoc({
  rel: ".grok/skills/og/SKILL.md",
  label: "Brand-asset pass",
  from: "## Brand-asset pass:",
  until: /\n## /,
});

test("SKILL.md tells the pass to self-check with the flag this CLI accepts", () => {
  const skill = readFileSync(join(skillDir, "SKILL.md"), "utf8");
  const invocations = skill.match(/node scripts\/brand-check\.mjs[^\n`]*/g) ?? [];
  assert.ok(invocations.length > 0);
  for (const line of invocations) {
    const argv = line.replace("node scripts/brand-check.mjs", "").trim().split(/\s+/);
    assert.equal(parseBrandCheckArgs(argv.filter(Boolean)).error, undefined, line);
  }
});

test("every hand-over the og skill prints is one this script accepts", () => {
  // The card and banner recipes live in the skill's references/, not SKILL.md.
  const docs = [
    join(skillDir, "SKILL.md"),
    ...readdirSync(join(skillDir, "references")).map((f) => join(skillDir, "references", f)),
  ];
  const invocations = docs.flatMap(
    (path) => readFileSync(path, "utf8").match(/node scripts\/write-atomic\.mjs[^\n`]*/g) ?? [],
  );
  assert.ok(invocations.length >= 3, "og.jpg, x-banner.jpg and site.json each hand over");
  for (const line of invocations) {
    const argv = line.replace("node scripts/write-atomic.mjs", "").trim().split(/\s+/);
    const args = parseWriteAtomicArgs(argv);
    assert.equal(args.error, undefined, line);
    assert.equal(
      stagingError({ staged: args.staged, target: args.target, publicDir: "/workspace/public" }),
      null,
      line,
    );
  }
});
