function readFreeResponseCap(): number {
  const raw = import.meta.env.VITE_FREE_RESPONSE_CAP;
  const parsed = typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN;
  if (Number.isFinite(parsed) && parsed >= 0) return Math.floor(parsed);
  return 10;
}

/** Free AI responses before the paywall. Override with VITE_FREE_RESPONSE_CAP. */
export const FREE_RESPONSE_CAP = readFreeResponseCap();
