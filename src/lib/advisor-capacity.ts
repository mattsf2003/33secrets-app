// A last line of defense per running server instance, independent of the
// provider's model quota and of any customer's free-response allowance.
const WINDOW_MS = 60_000;
const MAX_CALLS = 40;
const MEMORY_CEILING = MAX_CALLS - 4;

type Operation = "chat" | "revision" | "correction" | "continuation" | "memory" | "speech" | "transcription";
export type RateLimit = {
  ok: false;
  reason: "rate-limit";
  error: string;
  source: "application" | "gateway";
  retryAfterSeconds: number;
};

export function retrySeconds(value: string | null, now = Date.now()) {
  const raw = value?.trim() ?? "";
  const seconds = /^\d+$/.test(raw)
    ? Number(raw)
    : raw.endsWith("GMT")
      ? Math.ceil((Date.parse(raw) - now) / 1000)
      : NaN;
  return Number.isSafeInteger(seconds * 1000 + now) && seconds >= 0 ? Math.max(1, seconds) : 60;
}

export function capacityError(source: RateLimit["source"], retryAfterSeconds: number): RateLimit {
  return {
    ok: false,
    reason: "rate-limit",
    error: "The advisor was at capacity. You can retry this message.",
    source,
    retryAfterSeconds,
  };
}

export function createCapacityGuard() {
  const hits: number[] = [];
  const blockedUntil = new Map<string, number>();

  function limited(
    operation: Operation,
    model: string,
    source: RateLimit["source"],
    seconds: number,
    cached = false,
  ) {
    console.warn("advisor rate limit", {
      operation,
      model,
      source,
      status: 429,
      retryAfterSeconds: seconds,
      cached,
    });
    return capacityError(source, seconds);
  }

  return {
    check(operation: Operation, model: string, now = Date.now()) {
      const until = blockedUntil.get(model) ?? 0;
      if (until > now) return limited(operation, model, "gateway", Math.ceil((until - now) / 1000), true);
      blockedUntil.delete(model);
      while (hits.length && hits[0] <= now - WINDOW_MS) hits.shift();
      const ceiling = operation === "memory" ? MEMORY_CEILING : MAX_CALLS;
      if (hits.length >= ceiling) {
        const next = hits[hits.length - ceiling] + WINDOW_MS;
        return limited(operation, model, "application", Math.ceil((next - now) / 1000));
      }
      hits.push(now);
    },
    throttle(operation: Operation, model: string, headers: Headers, now = Date.now()) {
      const until = Math.max(
        blockedUntil.get(model) ?? 0,
        now + retrySeconds(headers.get("retry-after"), now) * 1000,
      );
      blockedUntil.set(model, until);
      return limited(operation, model, "gateway", Math.ceil((until - now) / 1000));
    },
  };
}

export const advisorCapacity = createCapacityGuard();
