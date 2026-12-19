import { protectedFetch } from "./auth/session-refresh.ts";
import type { BillingSummary } from "./stripe-portal.server.ts";

export const billingEndpoint = "/api/billing/portal";
const pollMs = 60_000;
const webhookDelayMs = 4_000;

// Only the account page watches for changes. The advisor menu just needs to
// know whether the customer has a portal link when the menu opens.
export function watchBillingSummary(
  accountPage: boolean,
  receive: (summary: BillingSummary) => void,
  failed: (accessDenied: boolean) => void,
) {
  let stopped = false;
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadline = Infinity;
  let retriedDeadline = Infinity;
  let retryAt = Infinity;
  let returning =
    accountPage &&
    new URLSearchParams(window.location.search).get("billing") === "return";

  function schedule() {
    if (stopped || !accountPage || document.hidden) return;
    const now = Date.now();
    // Re-evaluate distant (including annual) deadlines on each poll instead
    // of passing a potentially overflowing delay to the browser.
    const next = Math.min(
      now + pollMs,
      deadline > now ? deadline : Infinity,
      retryAt,
    );
    timer = setTimeout(refresh, Math.max(0, next - now));
  }

  async function refresh() {
    if (stopped || request || (accountPage && document.hidden)) return;
    clearTimeout(timer);
    const controller = new AbortController();
    request = controller;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    if (Date.now() >= retryAt) retryAt = Infinity;
    try {
      const response = await protectedFetch(billingEndpoint, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.status === 401 || response.status === 403) {
        if (!stopped) failed(true);
        return;
      }
      if (!response.ok) throw new Error("Billing unavailable");
      const data: BillingSummary = await response.json();
      if (stopped) return;
      deadline =
        data.status === "active"
          ? Math.min(
              data.endsAt ?? Infinity,
              data.renewsAt ?? Infinity,
              data.paidUntil ?? Infinity,
            ) * 1000
          : Infinity;
      receive(data);
    } catch {
      if (!stopped) failed(false);
    } finally {
      clearTimeout(timeout);
      request = undefined;
      // A portal redirect or period boundary can precede the webhook. Allow
      // one extra read per boundary, then fall back to the normal interval.
      if (
        returning ||
        (deadline <= Date.now() && deadline !== retriedDeadline)
      ) {
        returning = false;
        if (deadline <= Date.now()) retriedDeadline = deadline;
        retryAt = Date.now() + webhookDelayMs;
      }
      schedule();
    }
  }

  function visibility() {
    if (document.hidden) clearTimeout(timer);
    else void refresh();
  }
  function restore(event: PageTransitionEvent) {
    if (event.persisted) void refresh();
  }
  if (accountPage) {
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", visibility);
  }
  void refresh();
  return {
    refresh,
    stop() {
      stopped = true;
      clearTimeout(timer);
      request?.abort();
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", visibility);
    },
  };
}
