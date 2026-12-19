import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { watchBillingSummary } from "../src/lib/billing-refresh.ts";
import { membershipMessage } from "../src/lib/billing-messages.ts";

const now = 1800000000;
const active = {
  status: "active",
  linked: true,
  plan: "monthly",
  live: false,
  renewsAt: now + 3600,
  paidUntil: now + 3600,
  endsAt: null,
};

function setup(
  t,
  {
    account = true,
    search = "",
    hidden = false,
    respond = () => Response.json(active),
  } = {},
) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now * 1000 });
  globalThis.window = Object.assign(new EventTarget(), {
    location: { search },
  });
  globalThis.document = Object.assign(new EventTarget(), { hidden });
  const results = [],
    errors = [];
  const fetch = t.mock.method(globalThis, "fetch", respond);
  const watcher = watchBillingSummary(
    account,
    (data) => results.push(data),
    (denied) => errors.push(denied),
  );
  t.after(() => {
    watcher.stop();
    delete globalThis.window;
    delete globalThis.document;
  });
  const tick = async (ms) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  const visibility = (hidden) => {
    document.hidden = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  return {
    ...watcher,
    fetch,
    results,
    errors,
    tick,
    visibility,
    count: () => fetch.mock.callCount(),
  };
}

test("account checks use only uncached GETs, with one per visible minute", async (t) => {
  const { tick, count, visibility, fetch } = setup(t);
  await tick(0);
  await tick(59999);
  assert.equal(count(), 1);
  await tick(1);
  assert.equal(count(), 2);
  for (const {
    arguments: [url, init],
  } of fetch.mock.calls) {
    assert.equal(url, "/api/billing/portal");
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(init.cache, "no-store");
  }
  visibility(true);
  window.dispatchEvent(new Event("focus"));
  await tick(180000);
  assert.equal(count(), 2);
  visibility(false);
  window.dispatchEvent(new Event("focus"));
  await tick(0);
  assert.equal(count(), 3);
  window.dispatchEvent(new Event("focus"));
  await tick(0);
  assert.equal(count(), 4);
  window.dispatchEvent(new Event("pageshow"));
  assert.equal(count(), 4);
  window.dispatchEvent(
    Object.assign(new Event("pageshow"), { persisted: true }),
  );
  await tick(0);
  assert.equal(count(), 5);
});

test("a hidden account waits until visible and rechecks after sleeping through expiry", async (t) => {
  const { tick, count, visibility } = setup(t, { hidden: true });
  await tick(60000);
  assert.equal(count(), 0);
  visibility(false);
  await tick(0);
  visibility(true);
  await tick(3600000);
  assert.equal(count(), 1);
  visibility(false);
  await tick(0);
  assert.equal(count(), 2);
});

test("the menu checks once without timers or focus listeners", async (t) => {
  const { tick, count, visibility } = setup(t, {
    account: false,
    search: "?billing=return",
  });
  await tick(0);
  await tick(120000);
  window.dispatchEvent(new Event("focus"));
  visibility(true);
  visibility(false);
  assert.equal(count(), 1);
});

test("a delayed portal webhook gets one follow-up even with intervening focus", async (t) => {
  const { tick, count } = setup(t, { search: "?billing=return" });
  await tick(0);
  await tick(2000);
  window.dispatchEvent(new Event("focus"));
  await tick(1999);
  assert.equal(count(), 2);
  await tick(1);
  assert.equal(count(), 3);
  await tick(12000);
  assert.equal(count(), 3);
});

for (const key of ["endsAt", "renewsAt", "paidUntil"]) {
  test(
    key + " triggers a timely check and replaces the old deadline",
    async (t) => {
      let summary = { ...active, [key]: now + 8 };
      const { tick, count, results } = setup(t, {
        respond: () => Response.json(summary),
      });
      await tick(0);
      await tick(7999);
      assert.equal(count(), 1);
      summary =
        key === "renewsAt"
          ? {
              ...active,
              plan: "annual",
              renewsAt: now + 31536000,
              paidUntil: now + 31536000,
            }
          : { ...active, status: "canceled", paidUntil: null };
      await tick(1);
      assert.deepEqual(results.at(-1), summary);
      await tick(59999);
      assert.equal(count(), 2);
      await tick(1);
      assert.equal(count(), 3);
    },
  );
}

test("a stale renewal still gets one webhook retry, then regular polling", async (t) => {
  const { tick, count } = setup(t, {
    respond: () =>
      Response.json({ ...active, renewsAt: now + 1, paidUntil: null }),
  });
  await tick(0);
  await tick(1000);
  assert.equal(count(), 2);
  await tick(3999);
  assert.equal(count(), 2);
  await tick(1);
  assert.equal(count(), 3);
  await tick(59999);
  assert.equal(count(), 3);
  await tick(1);
  assert.equal(count(), 4);
});

const scheduled = {
  ...active,
  endsAt: now + 1,
  renewsAt: now + 1,
  paidUntil: now + 1,
};
const syncing = { ...scheduled, paidUntil: null };
const ended = { ...syncing, status: "canceled" };

for (const [delay, checks] of [
  [0, [0]],
  [8, [0, 4, 10]],
  [11, [0, 4, 10, 20]],
  [28, [0, 4, 10, 20, 30]],
  [45, [0, 4, 10, 20, 30, 90]],
]) {
  test(`cancellation confirmed after ${delay}s stops expiration checks`, async (t) => {
    const reads = [];
    const { tick, results } = setup(t, {
      respond: () => {
        const elapsed = Date.now() / 1000 - scheduled.endsAt;
        reads.push(elapsed);
        return Response.json(
          elapsed < 0 ? scheduled : elapsed < delay ? syncing : ended,
        );
      },
    });
    await tick(0);
    assert.equal(
      membershipMessage(results.at(-1)).title,
      "Cancellation scheduled.",
    );
    for (let second = 0; second <= checks.at(-1); second++) {
      await tick(1000);
      const message = membershipMessage(results.at(-1));
      if (second < checks.at(-1)) {
        assert.deepEqual(message, { title: "Updating membership status…" });
      } else {
        assert.match(message.title, /Membership ended/);
      }
    }
    await tick(59999);
    assert.deepEqual(reads, [-1, ...checks]);
    await tick(1);
    assert.equal(reads.at(-1), checks.at(-1) + 60);
  });
}

test("missing cancellation webhook falls back to minute polling without restarting", async (t) => {
  const { tick, count, results } = setup(t, {
    search: "?billing=return",
    respond: () => Response.json(syncing),
  });
  await tick(0);
  for (const ms of [1000, 4000, 6000, 10000, 10000, 60000, 60000]) {
    const before = count();
    await tick(ms - 1);
    assert.equal(count(), before);
    await tick(1);
    assert.equal(count(), before + 1);
  }
  assert.equal(
    membershipMessage(results.at(-1)).title,
    "Updating membership status…",
  );
});

test("reactivation or renewal replaces the old cancellation schedule", async (t) => {
  let summary = syncing;
  const { tick, count, results } = setup(t, {
    respond: () => Response.json(summary),
  });
  await tick(0);
  await tick(1000);
  summary = active;
  await tick(4000);
  assert.match(membershipMessage(results.at(-1)).timing, /^Renews /);
  await tick(59999);
  assert.equal(count(), 3);
  await tick(1);
  assert.equal(count(), 4);
});

test("returning to the account skips missed retries and keeps the original cutoff", async (t) => {
  let summary = syncing;
  const { tick, count, results, visibility } = setup(t, {
    respond: () => Response.json(summary),
  });
  await tick(0);
  await tick(1000);
  visibility(true);
  await tick(17000);
  assert.equal(count(), 2);
  visibility(false);
  window.dispatchEvent(new Event("focus"));
  await tick(2999);
  assert.equal(count(), 3);
  summary = ended;
  await tick(1);
  assert.equal(count(), 4);
  assert.deepEqual(results.at(-1), ended);
  await tick(10000);
  assert.equal(count(), 4);
});

test("a failed expiration read recovers on the next check and stops on access denial", async (t) => {
  let response = () => Response.json(scheduled);
  const { tick, errors, results, count } = setup(t, {
    respond: () => response(),
  });
  await tick(0);
  response = () => new Response(null, { status: 503 });
  await tick(1000);
  assert.deepEqual(errors, [false]);
  assert.deepEqual(results.at(-1), scheduled);
  response = () => Response.json(syncing);
  await tick(4000);
  assert.deepEqual(results.at(-1), syncing);
  response = () => new Response(null, { status: 403 });
  await tick(6000);
  assert.deepEqual(errors, [false, true]);
  await tick(20000);
  assert.equal(count(), 4);
});

test("temporary failures leave the last good result in place and support a manual retry", async (t) => {
  let response = () => Response.json(active);
  const { tick, results, errors, refresh } = setup(t, {
    respond: () => response(),
  });
  await tick(0);
  response = () => new Response(null, { status: 503 });
  await tick(60000);
  assert.deepEqual(results, [active]);
  assert.deepEqual(errors, [false]);
  response = () => Response.json({ ...active, status: "canceled" });
  await refresh();
  assert.equal(results.at(-1).status, "canceled");
  response = () => new Response(null, { status: 403 });
  await refresh();
  assert.deepEqual(errors, [false, true]);
});

test("stuck requests time out and can be retried without overlapping reads", async (t) => {
  const { refresh, tick, count, errors } = setup(t, {
    respond: (_, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
  });
  window.dispatchEvent(new Event("focus"));
  await refresh();
  assert.equal(count(), 1);
  await tick(10000);
  assert.deepEqual(errors, [false]);
  void refresh();
  assert.equal(count(), 2);
});

test("unmount aborts a read, ignores late results and removes scheduled work", async (t) => {
  let finish;
  const { stop, tick, visibility, fetch, results, errors, count } = setup(t, {
    search: "?billing=return",
    respond: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  stop();
  assert.equal(fetch.mock.calls[0].arguments[1].signal.aborted, true);
  finish(Response.json(active));
  await tick(0);
  visibility(false);
  window.dispatchEvent(new Event("focus"));
  await tick(120000);
  assert.deepEqual(results, []);
  assert.deepEqual(errors, []);
  assert.equal(count(), 1);
});
