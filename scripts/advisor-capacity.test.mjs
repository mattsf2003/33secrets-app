import { test } from "node:test";
import assert from "node:assert/strict";
import { createCapacityGuard, retrySeconds } from "../src/lib/advisor-capacity.ts";
import { complete, completeFully, reviseAnswer } from "../src/lib/advisor-chat.server.ts";
import { answerWords, revisionTarget, MAX_REVISION_CHARS } from "../src/lib/advisor-revision.ts";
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

const words = (count) => "coffee ".repeat(count).trim();
const reply = (content, finish_reason = "stop") =>
  Response.json({ choices: [{ finish_reason, message: { content } }] });
const revise = (text, mode, history = [user]) =>
  reviseAnswer(history, text, revisionTarget(text, mode), new AbortController().signal);

test("revision targets use the displayed text, with allowances for very short and long answers", () => {
  assert.equal(answerWords("1. **Let's** meet at 6:15.\n2) Café — first-date spot!"), 7);
  assert.equal(answerWords("... 🕛"), 0);
  assert.equal(revisionTarget("   ", "longer"), null);
  assert.equal(revisionTarget("x".repeat(MAX_REVISION_CHARS + 1), "longer"), null);
  assert.equal(revisionTarget("Coffee. Ten minutes. My treat.", "shorter"), null);
  assert.equal(revisionTarget(words(6), "shorter").max, 5);
  assert.equal(revisionTarget(words(1000), "longer"), null);
  assert.equal(revisionTarget(words(999), "longer").max, 1200);
  assert.deepEqual(revisionTarget(words(200), "shorter"), {
    mode: "shorter", words: 200, low: 100, high: 120, min: 70, max: 160,
  });
  assert.deepEqual(revisionTarget(words(200), "longer"), {
    mode: "longer", words: 200, low: 300, high: 400, min: 250, max: 500,
  });
});

test("repeated revisions always move in the requested direction and reach a stopping point", () => {
  for (const mode of ["shorter", "longer"]) {
    let count = 50;
    for (let step = 0; step < 30; step++) {
      const target = revisionTarget(words(count), mode);
      if (!target) break;
      assert.ok(target.min <= target.low && target.low <= target.high && target.high <= target.max);
      if (mode === "shorter") assert.ok(target.max < count);
      else assert.ok(target.min > count);
      count = mode === "shorter" ? target.max : target.min;
    }
    assert.equal(revisionTarget(words(count), mode), null);
  }
});

test("Longer corrects a shorter invitation using the original answer and screenshots both times", async (t) => {
  const source = "Coffee. Ten minutes. My treat.";
  const expanded = "Want to grab coffee for ten minutes? My treat.";
  const history = [user, answered, { role: "user", content: [
    { type: "text", text: "Reply to this." },
    { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
    { type: "image_url", image_url: { url: "data:image/png;base64,AQ==" } },
  ] }];
  const { fetch } = gateway(t, [reply("Coffee sometime this week?"), reply(expanded)]);
  assert.deepEqual(await revise(source, "longer", history), { ok: true, text: expanded });
  assert.equal(fetch.mock.callCount(), 2);
  for (const [i, call] of fetch.mock.calls.entries()) {
    const { messages } = JSON.parse(call.arguments[1].body);
    assert.equal(messages[0].role, "system");
    assert.doesNotMatch(messages[0].content, /Match length to the question|USER_MEMORY_PROFILE/);
    assert.deepEqual(messages.slice(1, -1), [...history, { role: "assistant", content: source }]);
    assert.equal(messages.at(-1).role, "user");
    assert.match(messages.at(-1).content, /5-word answer longer/);
    if (i) assert.match(messages.at(-1).content, /had 4 words/);
  }
});

test("Shorter and Longer alternate against the latest successful revision", async (t) => {
  const { fetch } = gateway(t, [reply(words(55)), reply(words(90))]);
  const first = await revise(words(100), "shorter");
  assert.ok(first.ok);
  assert.ok((await revise(first.text, "longer")).ok);
  assert.equal(fetch.mock.callCount(), 2);
  const { messages } = JSON.parse(fetch.mock.calls[1].arguments[1].body);
  assert.equal(messages.at(-2).content, first.text);
  assert.match(messages.at(-1).content, /55-word answer longer/);
});

test("two misses or a truncated correction never return a replacement or start a continuation", async (t) => {
  const { fetch } = gateway(t, [reply(words(150)), reply(words(93)), reply(words(60), "length"), reply(words(55), "length")]);
  for (let i = 1; i <= 2; i++) {
    const result = await revise(words(100), "shorter");
    assert.equal(result.ok, false);
    assert.equal(result.text, undefined);
    assert.match(result.error, /original is unchanged/);
    assert.equal(fetch.mock.callCount(), i * 2);
  }
});

test("a 429 on a correction ends the revision and honors the same cooldown", async (t) => {
  const { fetch, warn } = gateway(t, [reply(words(100)), throttle()]);
  const result = await revise(words(100), "shorter");
  assert.equal(result.reason, "rate-limit");
  assert.equal(result.retryAfterSeconds, 23);
  assert.equal(warn.mock.calls[0].arguments[1].operation, "correction");
  assert.equal((await revise(words(100), "longer")).reason, "rate-limit");
  assert.equal(fetch.mock.callCount(), 2);
});

test("no retries or text-only fallback on a revision request failure", async (t) => {
  const { fetch } = gateway(t, [new Response(null, { status: 503 }), throttle()]);
  assert.equal((await revise(words(100), "shorter")).ok, false);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal((await revise(words(100), "longer")).reason, "rate-limit");
  assert.equal(fetch.mock.callCount(), 2);
});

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
