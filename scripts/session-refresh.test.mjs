import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createAuthClient } from "better-auth/client";
import {
  protectedFetch,
  requestSessionCheck,
  watchGuestSignIn,
  watchSession,
} from "../src/lib/auth/session-refresh.ts";

function browser(t, refetch, subscribe = watchSession) {
  globalThis.window = new EventTarget();
  globalThis.document = new EventTarget();
  document.hidden = false;
  const stop = subscribe(refetch);
  t.after(() => {
    stop();
    delete globalThis.window;
    delete globalThis.document;
  });
  return stop;
}

test("guest returns preserve drafts unless another tab signed in", async (t) => {
  let signedIn = false;
  const probe = t.mock.fn(async () => signedIn);
  const refetch = t.mock.fn(async () => {});
  const stop = browser(t, refetch, (refresh) =>
    watchGuestSignIn(probe, refresh),
  );
  window.dispatchEvent(new Event("focus"));
  requestSessionCheck();
  assert.equal(probe.mock.callCount(), 0);
  document.dispatchEvent(new Event("visibilitychange"));
  await setImmediate();
  assert.equal(probe.mock.callCount(), 1);
  assert.equal(refetch.mock.callCount(), 0);
  signedIn = true;
  document.dispatchEvent(new Event("visibilitychange"));
  await setImmediate();
  assert.equal(refetch.mock.callCount(), 1);
  document.dispatchEvent(new Event("visibilitychange"));
  stop();
  await setImmediate();
  assert.equal(refetch.mock.callCount(), 1);
});

test("returning via focus, tab visibility or back/forward checks once per in-flight request", async (t) => {
  const refetch = t.mock.fn(async () => {});
  const stop = browser(t, refetch);
  window.dispatchEvent(new Event("pageshow"));
  document.hidden = true;
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  assert.equal(refetch.mock.callCount(), 0);

  document.hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("focus"));
  assert.equal(refetch.mock.callCount(), 1);
  assert.deepEqual(refetch.mock.calls[0].arguments, [
    { query: { disableCookieCache: true } },
  ]);
  await setImmediate();
  window.dispatchEvent(new Event("focus"));
  await setImmediate();
  const restored = Object.assign(new Event("pageshow"), { persisted: true });
  window.dispatchEvent(restored);
  assert.equal(refetch.mock.callCount(), 3);

  stop();
  await setImmediate();
  window.dispatchEvent(restored);
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  requestSessionCheck();
  assert.equal(refetch.mock.callCount(), 3);
});

test("protected 401 rechecks the session without replaying the action or consuming the response", async (t) => {
  const refetch = t.mock.fn(async () => {});
  browser(t, refetch);
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: "Sign in again" }, { status: 401 }),
  );
  const response = await protectedFetch("/api/billing/portal", {
    method: "POST",
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(refetch.mock.callCount(), 1);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "Sign in again" });
});

test("other responses, aborted requests and network failures do not signal expiration", async (t) => {
  const refetch = t.mock.fn(async () => {});
  browser(t, refetch);
  let status;
  t.mock.method(globalThis, "fetch", async () => {
    if (!status) throw new Error("offline");
    return new Response(null, { status });
  });
  await assert.rejects(protectedFetch("/api/admin/roles"), /offline/);
  for (status of [200, 400, 403, 429, 500, 503]) {
    assert.equal((await protectedFetch("/api/admin/roles")).status, status);
  }
  status = 401;
  await protectedFetch("/api/admin/roles", { signal: AbortSignal.abort() });
  assert.equal(refetch.mock.callCount(), 0);
});

const session = { user: { id: "customer" }, session: { id: "session" } };

async function signedInClient(t, respond) {
  const client = createAuthClient({
    baseURL: "http://localhost:8080",
    fetchOptions: { customFetchImpl: respond },
  });
  const atom = client.$store.atoms.session;
  await atom.value.refetch();
  assert.deepEqual(atom.value.data, session);
  browser(t, atom.value.refetch);
  return atom;
}

test("Better Auth retains the account on transient failures and clears it on confirmed expiry", async (t) => {
  let reply = () => Response.json(session);
  const atom = await signedInClient(t, async () => reply());
  for (const status of [0, 403, 429, 503, 200, 401]) {
    reply = () => {
      if (!status) throw new Error("offline");
      return Response.json(status === 200 ? session : { message: "error" }, {
        status,
      });
    };
    window.dispatchEvent(new Event("focus"));
    await setImmediate();
    assert.equal(atom.value.isRefetching, false);
    assert.deepEqual(atom.value.data, status === 401 ? null : session);
  }
});

test("a later revocation wins over a slow successful check on return", async (t) => {
  const slow = Promise.withResolvers();
  let requests = 0;
  const atom = await signedInClient(t, async () => {
    requests++;
    if (requests === 2) return slow.promise;
    return Response.json(requests === 1 ? session : null);
  });
  window.dispatchEvent(new Event("focus"));
  await setImmediate();
  assert.equal(atom.value.isRefetching, true);
  requestSessionCheck();
  await setImmediate();
  assert.equal(requests, 3);
  assert.equal(atom.value.data, null);
  slow.resolve(Response.json(session));
  await setImmediate();
  assert.equal(atom.value.data, null);
});
