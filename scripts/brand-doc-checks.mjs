import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { OG_PENDING_MAX_AGE_MS, OG_PENDING_REL_PATH } from "./brand-check.mjs";

const readDoc = (rel) => readFileSync(join(import.meta.dirname, "..", rel), "utf8");

function prohibitionSection({ rel, label, from, until }) {
  const doc = readDoc(rel);
  const start = doc.indexOf(from);
  assert.notEqual(start, -1, `${rel}: ${label} moved — no "${from.trim()}"`);
  const rest = doc.slice(start + from.length);
  const end = rest.search(until);
  // Markdown emphasis and prose wrapping both sit between the two words.
  return (from + (end === -1 ? rest : rest.slice(0, end))).replace(/[`*]/g, "").replace(/\s+/g, " ");
}

export function checkBrandDoc(section) {
  const { rel } = section;
  test(rel + " names the marker path and expiry", () => {
    // The minute count can wrap across lines.
    const bound = new RegExp(`${OG_PENDING_MAX_AGE_MS / 60_000}\\s+minutes`);
    const doc = readDoc(rel);
    assert.ok(doc.includes(`/workspace/${OG_PENDING_REL_PATH}`), `${rel}: marker path`);
    assert.ok(bound.test(doc), `${rel}: staleness bound`);
  });

  test(rel + " prohibits waiting for the brand task", () => {
    // Pinned on the shape of the prohibition, not on a negation being somewhere
    // nearby: "So: wait_tasks before the final verify, but never get_task_output"
    // keeps a negation in the sentence while instructing exactly the wait.
    const connectors = /(?:\s|[/,;]|\band\b|\bor\b|\bwait_tasks\b|\bget_task_output\b)+$/i;
    const negation = /\b(?:no|never|not|don['’]t)$/i;
    const where = `${section.rel} ${section.label}`;
    const prose = prohibitionSection(section);
    const mentions = [...prose.matchAll(/wait_tasks|get_task_output/g)];
    assert.ok(mentions.length >= 2, `${where}: the prohibition itself went missing`);
    for (const match of mentions) {
      const before = prose.slice(0, match.index).replace(connectors, "");
      const context = prose.slice(Math.max(0, match.index - 60), match.index + 20);
      assert.ok(negation.test(before), `${where}: not a prohibition: …${context}…`);
    }
  });
}
