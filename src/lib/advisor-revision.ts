import type { LengthMode } from "./store";

export type RevisionMode = Exclude<LengthMode, "auto">;
export const MAX_REVISION_CHARS = 48_000;
export const MIN_SHORTER_WORDS = 5;
export const LONGER_CUTOFF = 1000;
const MAX_EXPANDED_WORDS = 1200;

// Count displayed words rather than Markdown bullets or formatting. Keep
// contractions, hyphenated terms, decimals and times together.
export function answerWords(text: string) {
  return text.replace(/^[ \t]*\d+[.)][ \t]+/gm, "")
    .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:['’-][\p{L}\p{N}\p{M}]+|[.:]\d+)*/gu)?.length ?? 0;
}

export function revisionTarget(text: string, mode: RevisionMode) {
  if (!text || text.length > MAX_REVISION_CHARS) return null;
  const words = answerWords(text);
  if (!words) return null;
  // Give the model a narrow target and tolerate counting differences, while
  // still requiring a substantial change in the requested direction.
  if (mode === "shorter") {
    if (words <= MIN_SHORTER_WORDS) return null;
    return {
      mode, words,
      low: Math.max(MIN_SHORTER_WORDS, Math.round(words * 0.5)),
      high: Math.max(MIN_SHORTER_WORDS, Math.round(words * 0.6)),
      min: Math.max(MIN_SHORTER_WORDS, Math.floor(words * 0.35)),
      max: Math.max(MIN_SHORTER_WORDS, Math.floor(words * 0.8)),
    };
  }
  if (words >= LONGER_CUTOFF) return null;
  return {
    mode, words,
    low: Math.min(1100, Math.max(words + 4, Math.ceil(words * 1.5))),
    high: Math.min(MAX_EXPANDED_WORDS, Math.max(words + 8, words * 2)),
    min: Math.min(1100, Math.max(words + 2, Math.ceil(words * 1.25))),
    max: Math.min(MAX_EXPANDED_WORDS, Math.max(words + 12, Math.ceil(words * 2.5))),
  };
}

export type RevisionTarget = NonNullable<ReturnType<typeof revisionTarget>>;
