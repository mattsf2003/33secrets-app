import { advisorCapacity, type RateLimit } from "./advisor-capacity.ts";
import { memoryMessages, memorySettings, parseMemory } from "./advisor-memory.server.ts";
import { revisionSystem } from "./advisor-prompt.ts";
import { answerWords, type RevisionTarget } from "./advisor-revision.ts";
import { maskProfanity } from "./profanity.ts";

export type ChatContent =
  string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clampTokens(value: number): number {
  if (!Number.isFinite(value)) return 1024;
  return Math.max(256, Math.min(8192, Math.floor(value)));
}

function closeMarkdown(text: string): string {
  const marks = text.match(/\*\*/g)?.length ?? 0;
  return marks % 2 === 1 ? `${text}**` : text;
}

function joinContinuation(base: string, next: string): string {
  const extra = next.trim();
  if (!extra) return base;
  const max = Math.min(base.length, extra.length, 180);
  for (let size = max; size >= 16; size -= 1) {
    if (base.slice(-size) === extra.slice(0, size)) return base + extra.slice(size);
  }
  const needsSpace = base.length > 0 && !/[\s\n]$/.test(base) && !/^[\s.,;:)]/.test(extra);
  return `${base}${needsSpace ? " " : ""}${extra}`;
}

function httpFailure(status: number): string {
  if (status === 408 || status === 504) return "The advisor timed out after 90 seconds. Try again.";
  if (status >= 500) return "The advisor's server is temporarily unreachable. Try again.";
  return "The advisor couldn't answer just now. Try again.";
}

export async function complete(
  messages: { role: string; content: ChatContent }[],
  maxTokens: number,
  operation: "chat" | "memory" | "continuation" | "revision" | "correction",
  signal: AbortSignal,
  allowRetry = operation === "chat" || operation === "continuation",
): Promise<RateLimit | { ok: false; error: string; retryable?: boolean } | { ok: true; text: string; truncated: boolean }> {
  signal.throwIfAborted();
  const apiKey = process.env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) return { ok: false, error: "The advisor is offline in this preview. (Offline)" };
  const model = process.env.AI_CHAT_MODEL?.trim();
  if (!model) return { ok: false, error: "The advisor is offline. AI_CHAT_MODEL is not configured." };
  const limited = advisorCapacity.check(operation, model);
  if (limited) return limited;
  const tokens = clampTokens(maxTokens);
  let res: Response;
  try {
    res = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        ...(operation === "memory" ? memorySettings : {
          temperature: operation === "revision" || operation === "correction" ? 0.25 : 0.6,
          max_tokens: tokens,
        }),
        messages,
      }),
      signal,
    });
  } catch (error) {
    if (signal.aborted) return { ok: false, retryable: true, error: "The advisor timed out. Try again. (Timeout)" };
    const name = error instanceof Error ? error.name : "";
    console.error("advisor request failed", { operation, model, cause: "network" });
    if (allowRetry) {
      await delay(1500);
      return complete(messages, tokens, operation, signal, false);
    }
    if (name === "TimeoutError" || name === "AbortError") {
      return { ok: false, retryable: true, error: "The advisor timed out after 90 seconds. Try again. (Timeout)" };
    }
    return {
      ok: false,
      retryable: true,
      error: "The advisor could not be reached. The server may be temporarily unreachable. (Network)",
    };
  }
  if (!res.ok) {
    if (res.status !== 400) void res.body?.cancel().catch(() => {});
    if (res.status === 429) return advisorCapacity.throttle(operation, model, res.headers);
    console.error("advisor request failed", { operation, model, status: res.status });
    // Inspect token errors locally. Provider bodies can echo private prompts.
    const detail = res.status === 400 ? await res.text().catch(() => "") : "";
    if (allowRetry && (res.status === 502 || res.status === 503 || res.status === 504)) {
      await delay(1500);
      return complete(messages, tokens, operation, signal, false);
    }
    if (
      allowRetry &&
      res.status === 400 &&
      /max_tokens|max_completion_tokens|maximum context|too many tokens/i.test(detail) &&
      tokens > 2048
    ) {
      return complete(messages, 2048, operation, signal, false);
    }
    return { ok: false, retryable: res.status === 408 || res.status >= 500, error: `${httpFailure(res.status)} (Error ${res.status})` };
  }
  try {
    const body = (await res.json()) as {
      choices?: { finish_reason?: string; message?: { content?: string } }[];
      usage?: { completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
    };
    const choice = body.choices?.[0];
    if (operation === "memory" && choice?.finish_reason === "length") {
      // Capture the budget split even if the provider ran out before emitting any JSON.
      const total = body.usage?.completion_tokens;
      const reasoning = body.usage?.completion_tokens_details?.reasoning_tokens;
      console.warn("advisor memory budget", {
        limit: memorySettings.max_tokens,
        completionTokens: Number.isSafeInteger(total) ? total : undefined,
        reasoningTokens: Number.isSafeInteger(reasoning) ? reasoning : undefined,
      });
    }
    const text = choice?.message?.content?.trim() ?? "";
    if (!text) return { ok: false, retryable: true, error: "The advisor came back empty. Try again. (Error 502)" };
    return { ok: true, text, truncated: choice?.finish_reason === "length" };
  } catch {
    console.error("advisor request failed", { operation, model, cause: "bad json" });
    return {
      ok: false,
      retryable: true,
      error: "The advisor could not be reached. The server may be temporarily unreachable. (Error 502)",
    };
  }
}

// One call per job attempt. Only the background queue may schedule a retry.
export async function extractProfile(data: { memory: string; userText: string }) {
  const result = await complete(memoryMessages(data), memorySettings.max_tokens, "memory", AbortSignal.timeout(30_000));
  if (!result.ok) {
    if ("reason" in result) return result;
    console.warn("advisor memory", { outcome: result.retryable ? "transient-failure" : "unavailable" });
    return { ok: false as const, retryAfterSeconds: result.retryable ? 5 : undefined };
  }
  const parsed = result.truncated ? { ok: false as const, cause: "truncated" } : parseMemory(result.text);
  if (!parsed.ok) {
    console.warn("advisor memory", { outcome: parsed.cause });
    return { ok: false as const, retryAfterSeconds: 2 };
  }
  // A valid empty update is expected for many ordinary questions.
  console.info("advisor memory", { outcome: parsed.hasFacts ? "extracted" : "no-facts" });
  return { ok: true as const, patch: parsed.hasFacts ? parsed.patch : null };
}

// Both attempts share the caller's reservation, deadline and capacity guard.
// Never drop the source, fall back to text-only, or continue a partial edit.
export async function reviseAnswer(
  history: { role: "assistant" | "user"; content: ChatContent }[],
  source: string,
  target: RevisionTarget,
  signal: AbortSignal,
) {
  const { mode, words, low, high, min, max } = target;
  const goal = low === high ? `${low} words` : `${low}–${high} words`;
  const guidance = mode === "shorter"
    ? "Cut repetition, secondary examples and unnecessary explanation. Retain the essential details."
    : "Expand the existing points naturally. For advice, add useful reasoning or an example. For a message or summary, elaborate only on the details already given.";
  const instruction = `Make the preceding ${words}-word answer ${mode}. Aim for ${goal}. ${guidance}`;
  const turns = [
    { role: "system", content: revisionSystem },
    ...history,
    { role: "assistant", content: source },
  ];
  let correction = "";
  for (const operation of ["revision", "correction"] as const) {
    const result = await complete(
      [...turns, { role: "user", content: instruction + correction }],
      8192,
      operation,
      signal,
    );
    if (!result.ok) return result;
    const text = maskProfanity(closeMarkdown(result.text));
    const count = answerWords(text);
    if (!result.truncated && count >= min && count <= max) return { ok: true as const, text };
    const issue = result.truncated ? "was cut off" : `had ${count} words`;
    correction = ` Your last attempt ${issue}. Rewrite the original answer in ${goal}. Count silently before returning the complete revision.`;
  }
  return {
    ok: false as const,
    error: `Couldn’t make this answer ${mode}. The original is unchanged. No free response was used.`,
  };
}

export async function completeFully(
  messages: { role: string; content: ChatContent }[],
  maxTokens: number,
  signal: AbortSignal,
) {
  let result = await complete(messages, maxTokens, "chat", signal);
  if (!result.ok) return result;
  let text = result.text;
  const thread = messages.filter((message, index) => message.role !== "system" || index === 0);
  let rounds = 0;
  while (result.truncated && rounds < 2) {
    rounds += 1;
    thread.push({ role: "assistant", content: text });
    thread.push({
      role: "user",
      content:
        "Continue from the exact cutoff. Do not repeat what you already wrote and do not restart the list at 1. Finish every remaining numbered point and end on a complete sentence.",
    });
    const follow = await complete(thread, maxTokens, "continuation", signal);
    // Don't bill a truncated answer when the continuation was throttled.
    if (!follow.ok) {
      if ("reason" in follow) return follow;
      break;
    }
    text = joinContinuation(text, follow.text);
    result = follow;
  }
  return { ok: true as const, text: maskProfanity(closeMarkdown(text)) };
}
