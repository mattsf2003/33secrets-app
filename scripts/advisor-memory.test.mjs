import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemoryQueue, memorySource, needsMemory } from "../src/lib/advisor-memory-queue.ts";
import { EMPTY_MEMORY, mergeMemory } from "../src/lib/memory.ts";

const job = { threadId: "thread", messageId: "turn", createdAt: 100 };
const question = { id: "turn", role: "user", createdAt: 100, content: "I live in Raleigh." };
const answer = { role: "assistant", content: "Reply" };

test("short factual messages can qualify without the word remember", () => {
  for (const text of [
    "My name is Milo.", "I'm Milo", "I live in Raleigh.", "I'm 32 years old.", "I’m 5'2\".",
    "I'm divorced.", "I have two kids.", "Her name is Sarah.", "I work in IT.", "My dog is Max.",
    "I prefer coffee.", "Remember my dog.", "I'm Catholic.", "I’m from Austin.",
  ]) {
    assert.ok(needsMemory(text), text);
    assert.equal(needsMemory(text, { ...question, content: text }, answer), false);
  }
  for (const text of ["", " Yes ", "Okay.", "Thanks!", "Nope", "Explain more.", "Try again", "I agree.", "What is my name?", "Summarize date details."]) {
    assert.equal(needsMemory(text), false, text);
  }
});

test("a pending reference can only read the same successfully answered user turn", () => {
  const read = (...messages) => memorySource([{ id: "thread", messages }], job);
  assert.equal(read(question, answer), question.content);
  assert.equal(read(question, { ...answer, content: "Shorter" }), question.content);
  assert.equal(memorySource([], job), undefined);
  assert.equal(read(question), undefined);
  assert.equal(read(question, { ...answer, error: true }), undefined);
  assert.equal(read({ ...question, createdAt: 101 }, answer), undefined);
  assert.equal(read({ ...question, role: "assistant" }, answer), undefined);
});

test("empty fields preserve existing facts and updated people retain their IDs", () => {
  const base = { ...EMPTY_MEMORY, location: "Raleigh", women: [{ id: "s", name: "Sarah", details: "Met" }] };
  const next = mergeMemory(base, { location: "", age: "32", women: [{ name: "Sarah", details: "Met twice" }] });
  assert.equal(next.location, "Raleigh");
  assert.equal(next.age, "32");
  assert.deepEqual(next.women, [{ id: "s", name: "Sarah", details: "Met twice" }]);
  assert.equal(base.women[0].details, "Met");
});

function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  t.mock.method(console, "warn", () => {});
  const entries = new Map();
  const storage = () => ({
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  });
  const create = (run, scope = "guest") => {
    const queue = createMemoryQueue(run, scope, storage);
    queue.resume();
    return queue;
  };
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await Promise.resolve();
  };
  return { create, tick, entries };
}

test("refresh recovers queued references only for the original identity and removes completed work", async t => {
  const { create, tick, entries } = setup(t);
  const calls = [];
  const run = async turn => { calls.push(turn.messageId); };
  const first = create(run);
  first.add(job);
  await tick(500);
  first.stop();
  const saved = JSON.parse(entries.get("guest-pending-memory"));
  assert.deepEqual(saved.queue, [{ ...job, attempts: 0 }]);
  create(run, "account-a");
  await tick(2000);
  assert.deepEqual(calls, []);
  const restored = create(run);
  await tick(1500);
  assert.deepEqual(calls, ["turn"]);
  assert.equal(entries.size, 0);
  restored.stop();
  create(run);
  await tick(5000);
  assert.deepEqual(calls, ["turn"]);
});

test("a cooldown and one shared retry budget survive refresh", async t => {
  const { create, tick } = setup(t);
  let count = 0;
  const run = async () => { count++; return 12; };
  const first = create(run);
  first.add(job);
  await tick(1500);
  first.stop();
  const second = create(run);
  await tick(13499);
  assert.equal(count, 1);
  await tick(1);
  second.stop();
  create(run);
  await tick(60000);
  assert.equal(count, 2);
});

test("repeated reloads during extraction do not reset the attempt count or allow stale writes", async t => {
  const { create, tick, entries } = setup(t);
  const checks = [];
  const run = async (_job, valid) => {
    checks.push(valid);
    await new Promise(() => {});
  };
  const first = create(run);
  first.add(job);
  await tick(1500);
  first.stop();
  const second = create(run);
  await tick(1500);
  second.stop();
  create(run);
  await tick(60000);
  assert.deepEqual(checks.map(valid => valid()), [false, false]);
  assert.equal(entries.size, 0);
});

test("manual save or clear cancels restored jobs and invalidates an in-flight write", async t => {
  const { create, tick, entries } = setup(t);
  let valid;
  let finish;
  let calls = 0;
  const run = async (_job, check) => {
    calls++;
    valid = check;
    await new Promise(resolve => { finish = resolve; });
    return 2;
  };
  const first = create(run);
  first.add(job);
  first.add({ ...job, messageId: "other" });
  first.stop();
  const restored = create(run);
  await tick(1500);
  assert.ok(valid());
  restored.clear();
  assert.ok(!valid());
  finish();
  await tick(0);
  assert.equal(entries.size, 0);
  create(run);
  await tick(60000);
  assert.equal(calls, 1);
});

test("blocked browser storage and a transport failure leave a single in-memory retry", async t => {
  const { tick } = setup(t);
  let calls = 0;
  const queue = createMemoryQueue(async () => {
    calls++;
    throw Error("private message");
  }, "guest", () => { throw Error("Access denied"); });
  queue.resume();
  queue.add(job);
  await tick(1500);
  await tick(6500);
  await tick(60000);
  assert.equal(calls, 2);
});

test("corrupt session data is discarded and a stale job never supersedes an edit", async t => {
  const { create, tick, entries } = setup(t);
  entries.set("guest-pending-memory", "{");
  const applied = [];
  const queue = create(async (source, valid) => {
    await Promise.resolve();
    if (valid()) applied.push(source.createdAt);
  });
  assert.equal(entries.size, 0);
  queue.add({ ...job, text: "private" });
  assert.ok(!entries.get("guest-pending-memory").includes("private"));
  t.mock.timers.tick(1500);
  queue.add({ ...job, createdAt: 200 });
  await tick(0);
  await tick(1500);
  assert.deepEqual(applied, [200]);
});
