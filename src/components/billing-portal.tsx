import { protectedFetch } from "@/lib/auth/session-refresh";
import { useEffect, useRef, useState } from "react";
import { CreditCard, ExternalLink } from "lucide-react";
import type { BillingSummary } from "@/lib/stripe-portal.server";

import { billingEndpoint, watchBillingSummary } from "@/lib/billing-refresh";

import {
  billingLabels,
  membershipMessage,
  portalUnavailable,
} from "@/lib/billing-messages";

// Opening the menu never creates a Stripe session.
export function BillingPortal({ beforeLeave }: { beforeLeave?: () => void }) {
  const [summary, setSummary] = useState<BillingSummary>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const opening = useRef<AbortController | null>(null);
  const menu = Boolean(beforeLeave);

  const [refreshError, setRefreshError] = useState("");
  const monitor = useRef<ReturnType<typeof watchBillingSummary> | null>(null);
  useEffect(() => {
    const watcher = watchBillingSummary(
      !menu,
      (data) => {
        setSummary(data);
        setRefreshError("");
      },
      (accessDenied) => {
        if (accessDenied) setSummary(undefined);
        setRefreshError(
          accessDenied
            ? "Sign in with a verified account to manage billing."
            : "Couldn’t refresh billing details.",
        );
      },
    );
    monitor.current = watcher;
    return () => {
      watcher.stop();
      monitor.current = null;
      opening.current?.abort();
    };
  }, [menu]);

  async function open() {
    if (opening.current) return;
    const controller = new AbortController();
    opening.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await protectedFetch(billingEndpoint, {
        method: "POST",
        cache: "no-store",
        signal: controller.signal,
      });
      if (response.status === 401) {
        setError("Sign in again to manage billing.");
        return;
      }
      if (!response.ok) throw new Error();
      const { url } = await response.json();
      if (new URL(url).origin !== "https://billing.stripe.com")
        throw new Error();
      if (controller.signal.aborted) return;
      beforeLeave?.();
      window.location.assign(url);
    } catch {
      if (!controller.signal.aborted) setError(portalUnavailable);
    } finally {
      opening.current = null;
      setBusy(false);
    }
  }

  const notice = !menu && refreshError && (
    <p className="mt-3 text-sm text-muted" role="alert">
      {refreshError}{" "}
      <button
        type="button"
        className="min-h-10 text-gold-light underline"
        onClick={() => void monitor.current?.refresh()}
      >
        Retry
      </button>
    </p>
  );
  if (!summary?.linked) return notice || null;
  const action = (
    <button
      type="button"
      disabled={busy}
      onClick={open}
      className={
        menu
          ? "brand-title flex min-h-11 w-full items-center gap-2 rounded-xl px-3 text-left text-sm text-fg hover:bg-raised disabled:opacity-50"
          : "mt-4 flex min-h-11 w-full items-center justify-center gap-2 rounded-full bg-gold-light px-4 text-sm font-bold text-black hover:bg-white disabled:opacity-60"
      }
    >
      <CreditCard aria-hidden="true" className="size-4" />
      {busy
        ? "Opening Stripe…"
        : menu && !summary.live
          ? "Manage billing (sandbox)"
          : "Manage billing"}
      <ExternalLink aria-hidden="true" className="size-3.5" />
    </button>
  );
  const message = error && (
    <p role="alert" className="px-3 py-2 text-sm text-gold-light">
      {error}
    </p>
  );
  if (menu)
    return (
      <>
        {action}
        {message}
      </>
    );
  const { title, timing } = membershipMessage(summary);
  return (
    <section className="my-4 min-w-0 rounded-xl border border-gold/30 bg-surface p-4 text-sm">
      <h2 className="font-semibold">Membership</h2>
      <p className="mt-1 text-muted">{title}</p>
      {timing && (
        <>
          <p className="mt-1 leading-relaxed text-balance [overflow-wrap:anywhere]">
            {timing}
          </p>
          <p className="mt-2 text-xs text-muted">
            All times are shown in your local time zone.
          </p>
        </>
      )}
      {notice}
      {action}
      {message}
      <p className="mt-3 text-center text-xs text-muted">
        {billingLabels(summary.live).portal}
      </p>
    </section>
  );
}
