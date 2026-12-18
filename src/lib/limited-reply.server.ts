import { getRequest } from "@tanstack/react-start/server";
import { getSql, withTransaction } from "./db";
import { currentIdentity } from "./guest.server";
import { finishReply, reserveReply } from "./trial.server";
import type { RateLimit } from "./advisor-capacity";

type Reply = RateLimit | { ok: true; text: string } | { ok: false; error: string };

const errors = {
  session: "Your trial session changed. Enable cookies and try again.",
  busy: "A reply is already in progress. Please wait for it to finish.",
  duplicate:
    "This request already completed. Check the conversation before sending it again.",
  limit: "You’ve used your free responses.",
};

export async function withTrial(
  userId: string | undefined,
  requestId: string,
  generate: (signal: AbortSignal) => Promise<Reply>,
) {
  const identity = currentIdentity(userId);
  if (!identity)
    return {
      ok: false as const,
      error: errors.session,
      reason: "session" as const,
    };
  const decision = await withTransaction((sql) =>
    reserveReply(sql, identity, requestId),
  );
  if (decision.kind !== "reserved") {
    return {
      ok: false as const,
      error: errors[decision.kind],
      reason: decision.kind,
    };
  }

  // One deadline and reservation cover the original call, fallbacks and
  // continuations. Finish before the browser timeout and the two-minute lease.
  const signal = AbortSignal.any([
    getRequest().signal,
    AbortSignal.timeout(80_000),
  ]);
  const sql = await getSql();
  let reply: Reply;
  try {
    reply = await generate(signal);
    if (signal.aborted)
      reply = {
        ok: false,
        error: "The advisor timed out. Please try again. (Timeout)",
      };
  } catch (error) {
    await finishReply(sql, decision.reservation, false);
    throw error;
  }
  const completed = await finishReply(sql, decision.reservation, reply.ok);
  if (reply.ok && !completed) {
    return {
      ok: false as const,
      error: "The request expired. Please try again.",
    };
  }
  return reply;
}
