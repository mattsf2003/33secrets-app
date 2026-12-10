import assert from "node:assert/strict";
import test from "node:test";
import { zipSync } from "fflate";
import { extractDocxText, extractPdfText } from "./attachments.ts";
import { maskProfanity } from "./profanity.ts";

test("curse words stay masked and are not treated as empty", () => {
  const masked = maskProfanity("This bitch left me on read");
  assert.match(masked, /^This b\*+ left me on read$/);
  assert.ok(masked.trim().length > 10);
});

test("docx entities decode into readable text", () => {
  const xml = `<?xml version="1.0"?><w:document><w:p><w:t>She left & blocked him</w:t></w:p></w:document>`;
  const packed = zipSync({ "word/document.xml": new TextEncoder().encode(xml) });
  assert.equal(extractDocxText(packed), "She left & blocked him");
});

test("pdf literals are extracted", () => {
  const source = "BT (She pulled away) Tj ET";
  assert.equal(extractPdfText(new TextEncoder().encode(source)), "She pulled away");
});
