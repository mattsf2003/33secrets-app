import { test } from "node:test";
import assert from "node:assert/strict";
import { createCapacityGuard, retrySeconds } from "../src/lib/advisor-capacity.ts";
import { complete, completeFully } from "../src/lib/advisor-chat.server.ts";
import { createMemoryQueue, needsMemory } from "../src/lib/advisor-memory-queue.ts";

const prompt = "Suggest a coffee invitation for a first date.";
const user = { role: "user", content: prompt };
const answered = { role: "assistant", content: "Reply" };
const job = { threadId: "one", messageId: "turn", text: prompt };

test("memory runs once for new, changed or previously unanswered text", () => {
  assert.equal(needsMemory(prompt), true);
  assert.equal(needsMemory("short"), false);
  assert.equal(needsMemory(prompt, user, answered), false);
  assert.equal(needsMemory(prompt + " Indoors.", user, answered), true);
  assert.equal(needsMemory(prompt, user, { ...answered, error: true }), true);
  assert.equal(needsMemory(prompt, user), true);
});

test("Retry-After honors seconds, HTTP dates and a safe missing-header fallback", () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(retrySeconds("24", now), 24);
  assert.equal(retrySeconds(new Date(now + 12_000).toUTCString(), now + 200), 12);
  assert.equal(retrySeconds("0", now), 1);
  for (const raw of [null, "", "-2", "12oops", "1.3", "n/a", "9".repeat(80)]) {
    assert.equal(retrySeconds(raw, now), 60);
  }
});

test("concurrent calls share the rolling window and memory leaves foreground room", async (t) => {
  t.mock.method(console, "warn", () => {});
  const guard = createCapacityGuard();
  const attempts = await Promise.all(Array.from({ length: 38 }, async () => guard.check("memory", "a", 0)));
  assert.equal(attempts.filter(Boolean).length, 2);
  for (let i = 0; i < 4; ++i) assert.equal(guard.check("chat", "a", 5000), undefined);
  const limit = guard.check("chat", "a", 9500);
  assert.equal(limit.source, "application");
  assert.equal(limit.retryAfterSeconds, 51);
  assert.equal(guard.check("chat", "a", 60_000), undefined);
});

test("a late 429 cannot shorten an existing block or block another model", (t) => {
  t.mock.method(console, "warn", () => {});
  const guard = createCapacityGuard();
  const throttle = (s, now) => guard.throttle("chat", "a", new Headers({ "retry-after": s }), now);
  throttle("16", 0);
  assert.equal(throttle("2", 1000).retryAfterSeconds, 15);
  assert.equal(guard.check("memory", "a", 15000).retryAfterSeconds, 1);
  assert.equal(guard.check("transcription", "b", 15000), undefined);
  assert.equal(guard.check("chat", "a", 16000), undefined);
});

function gateway(t, responses) {
  const oldModel = process.env.AI_CHAT_MODEL;
  const oldKey = process.env.AI_GATEWAY_API_KEY;
  process.env.AI_CHAT_MODEL = t.name;
  process.env.AI_GATEWAY_API_KEY = "test-only";
  t.after(() => {
    if (oldModel === undefined) delete process.env.AI_CHAT_MODEL;
    else process.env.AI_CHAT_MODEL = oldModel;
    if (oldKey === undefined) delete process.env.AI_GATEWAY_API_KEY;
    else process.env.AI_GATEWAY_API_KEY = oldKey;
  });
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  const fetch = t.mock.method(globalThis, "fetch", async () => responses.shift());
  return { fetch, warn, error };
}

const throttle = () => new Response("private upstream details", { status: 429, headers: { "retry-after": "23" } });

test("429 is terminal for chat, blocks background calls and keeps logs private", async (t) => {
  const { fetch, warn, error } = gateway(t, [throttle()]);
  const signal = new AbortController().signal;
  const result = await completeFully([user], 4096, signal);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "rate-limit");
  assert.equal(result.source, "gateway");
  assert.equal(result.retryAfterSeconds, 23);
  const memory = await complete([user], 420, "memory", signal);
  assert.equal(memory.reason, "rate-limit");
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(
    warn.mock.calls.map((c) => c.arguments[1].operation),
    ["chat", "memory"],
  );
  const logs = JSON.stringify([...warn.mock.calls, ...error.mock.calls].map((c) => c.arguments));
  for (const value of ["private upstream details", prompt, "test-only"]) assert.equal(logs.includes(value), false);
});

test("a throttled continuation cannot settle a trial slot as successful", async (t) => {
  const partial = Response.json({ choices: [{ finish_reason: "length", message: { content: "partial" } }] });
  const { fetch } = gateway(t, [partial, throttle()]);
  const result = await completeFully([user], 4096, new AbortController().signal);
  assert.equal(result.ok, false);
  assert.equal(result.reason, "rate-limit");
  assert.equal(fetch.mock.callCount(), 2);
});

test("memory does not retry transient failures in the foreground", async (t) => {
  const { fetch, error } = gateway(t, [new Response("private upstream details", { status: 503 })]);
  const result = await complete([user], 420, "memory", new AbortController().signal);
  assert.equal(result.ok, false);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(JSON.stringify(error.mock.calls[0].arguments).includes("private upstream details"), false);
});

test("queued memory yields to chat, coalesces edits, then retries a 429 only once", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const calls = [];
  const queue = createMemoryQueue(async (turn) => {
    calls.push(turn.text);
    return 5;
  });
  queue.add(job);
  queue.add({ ...job, text: "changed" });
  queue.pause(true);
  t.mock.timers.tick(10000);
  assert.deepEqual(calls, []);
  queue.pause(false, Date.now() + 3000);
  t.mock.timers.tick(4499);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(calls, ["changed"]);
  t.mock.timers.tick(6499);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  await Promise.resolve();
  t.mock.timers.tick(60000);
  assert.deepEqual(calls, ["changed", "changed"]);
});

test("clearing the vault invalidates in-flight and queued background work", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const writes = [];
  const queue = createMemoryQueue(async (turn, valid) => {
    await Promise.resolve();
    if (valid()) writes.push(turn.text);
  });
  queue.add(job);
  queue.add({ ...job, messageId: "another" });
  t.mock.timers.tick(1500);
  queue.clear();
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(60000);
  assert.deepEqual(writes, []);
});
