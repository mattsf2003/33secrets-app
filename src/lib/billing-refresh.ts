import { protectedFetch } from "./auth/session-refresh.ts";
import type { BillingSummary } from "./stripe-portal.server.ts";

export const billingEndpoint = "/api/billing/portal";
const pollMs = 60_000;
const webhookDelayMs = 4_000;
const cancellationCheckOffsetsMs = [0, 4_000, 10_000, 20_000, 30_000];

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
  let cancellationAt = Infinity;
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
    let next = Math.min(
      now + pollMs,
      deadline > now ? deadline : Infinity,
      retryAt,
    );
    // Use absolute offsets so slow reads and returning tabs skip missed checks
    // instead of replaying them or restarting the retry window.
    const offset = cancellationCheckOffsetsMs.find(
      (ms) => cancellationAt + ms > now,
    );
    if (offset !== undefined) next = Math.min(next, cancellationAt + offset);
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
        deadline = cancellationAt = retryAt = Infinity;
        returning = false;
        if (!stopped) failed(true);
        return;
      }
      if (!response.ok) throw new Error("Billing unavailable");
      const data: BillingSummary = await response.json();
      if (stopped) return;
      if (data.status === "active") {
        cancellationAt = (data.endsAt ?? Infinity) * 1000;
        deadline =
          Math.min(data.renewsAt ?? Infinity, data.paidUntil ?? Infinity) *
          1000;
      } else {
        cancellationAt = deadline = Infinity;
      }
      receive(data);
    } catch {
      if (!stopped) failed(false);
    } finally {
      clearTimeout(timeout);
      request = undefined;
      // Expiration checks cover any overlapping portal/period follow-up.
      const now = Date.now();
      if (cancellationAt <= now) {
        retryAt = Infinity;
      } else if (
        returning ||
        (deadline <= now && deadline !== retriedDeadline)
      ) {
        if (deadline <= now) retriedDeadline = deadline;
        retryAt = now + webhookDelayMs;
      }
      returning = false;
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
