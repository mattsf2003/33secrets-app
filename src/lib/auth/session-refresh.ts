// Only requests that require an app session should signal this event. A 401
// during sign-in, for example, is a credentials error, not an expired session.
const unauthorized = "33secrets:session-unauthorized";

export function requestSessionCheck() {
  window.dispatchEvent(new Event(unauthorized));
}

export async function protectedFetch(input: string, init?: RequestInit) {
  const response = await fetch(input, init);
  if (response.status === 401 && !init?.signal?.aborted) requestSessionCheck();
  return response;
}

// Keep Better Auth's guest-tab sign-in detection. Refetching its shared store
// while still a guest would set isPending and unmount the advisor mid-draft.
export function watchGuestSignIn(
  hasSession: () => Promise<boolean>,
  refetch: () => Promise<void>,
) {
  let active = true;
  let checking = false;
  async function onVisibility() {
    if (document.hidden || checking) return;
    checking = true;
    try {
      if ((await hasSession()) && active) await refetch();
    } catch {
      // Stay in guest mode if the session check is unavailable.
    } finally {
      checking = false;
    }
  }
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    active = false;
    document.removeEventListener("visibilitychange", onVisibility);
  };
}

export function watchSession(
  refetch: (options: { query: { disableCookieCache: true } }) => Promise<void>,
) {
  let pending: Promise<void> | undefined;
  function check() {
    // Better Auth retains the current user on network and server errors.
    // A protected 401 supersedes a check that may predate revocation.
    const request = refetch({ query: { disableCookieCache: true } });
    pending = request;
    const done = () => {
      if (pending === request) pending = undefined;
    };
    void request.then(done, done);
  }

  function onReturn() {
    if (!document.hidden && !pending) check();
  }

  function onPageShow(event: PageTransitionEvent) {
    if (event.persisted) onReturn();
  }

  window.addEventListener("focus", onReturn);
  window.addEventListener("pageshow", onPageShow);
  document.addEventListener("visibilitychange", onReturn);
  window.addEventListener(unauthorized, check);
  return () => {
    window.removeEventListener("focus", onReturn);
    window.removeEventListener("pageshow", onPageShow);
    document.removeEventListener("visibilitychange", onReturn);
    window.removeEventListener(unauthorized, check);
  };
}
