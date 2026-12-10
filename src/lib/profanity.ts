const BANNED: RegExp[] = [
  /\bmotherfuck\w*/gi,
  /\bbullshit\w*/gi,
  /\bfuck\w*/gi,
  /\bshit\w*/gi,
  /\bbitch\w*/gi,
  /\bdamn\w*/gi,
  /\bassholes?\b/gi,
  /\bbastards?\b/gi,
  /\bgoddamn\w*/gi,
  /\bhell\b/gi,
  /\bcocks?\b/gi,
  /\bdicks?\b/gi,
  /\bpuss(?:y|ies)\b/gi,
  /\bwhores?\b/gi,
  /\bsluts?\b/gi,
  /\bcunts?\b/gi,
  /\bstfu\b/gi,
  /\bwtf\b/gi,
  /\blmfao\b/gi,
];

export function maskProfanity(text: string): string {
  return BANNED.reduce((acc, regex) => {
    regex.lastIndex = 0;
    return acc.replace(regex, (match) => {
      if (!match) return match;
      return match[0] + "*".repeat(Math.max(match.length - 1, 1));
    });
  }, text);
}

export function maskOnBoundary(text: string): string {
  if (!text) return text;
  const last = text.slice(-1);
  if (/[\s,.!?;:'")\]]/.test(last)) return maskProfanity(text);
  return text;
}
