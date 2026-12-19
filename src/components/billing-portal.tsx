import { protectedFetch } from "@/lib/auth/session-refresh";
import { useEffect, useRef, useState } from "react";
import { CreditCard, ExternalLink } from "lucide-react";
import type { BillingSummary } from "@/lib/stripe-portal.server";

const endpoint = "/api/billing/portal";

function membershipText(summary: BillingSummary) {
  if (!summary.plan) return "View your billing history and payment methods.";
  const title = summary.plan === "monthly" ? "Monthly" : "Annual";
  const date = summary.endsAt ?? summary.renewsAt;
  if (summary.status === "active" && date) {
    const day = new Date(date * 1000).toLocaleDateString(undefined, {
      dateStyle: "long",
    });
    return title + (summary.endsAt ? " · Ends " : " · Renews ") + day;
  }
  if (summary.status === "past_due" || summary.status === "unpaid")
    return title + " · Payment overdue. Review your payment method in Stripe.";
  if (summary.status === "canceled" || summary.status === "incomplete_expired")
    return title + " · Ended";
  if (summary.status === "paused") return title + " · Paused";
  return title + " · Payment pending";
}

// Opening the menu never creates a Stripe session.
export function BillingPortal({ beforeLeave }: { beforeLeave?: () => void }) {
  const [summary, setSummary] = useState<BillingSummary>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const opening = useRef<AbortController | null>(null);
  const menu = Boolean(beforeLeave);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await protectedFetch(endpoint, {
          cache: "no-store",
          signal,
        });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!signal.aborted) {
          setSummary(data);
          if (!opening.current) setError("");
        }
      } catch {
        if (!signal.aborted)
          setError("Couldn’t load billing details. Reload to try again.");
      }
    }
    // The portal can return immediately before the subscription webhook arrives.
    let timer: number | undefined;
    void load().then(() => {
      if (
        !signal.aborted &&
        new URLSearchParams(window.location.search).get("billing") === "return"
      )
        timer = window.setTimeout(load, 4000);
    });
    return () => {
      controller.abort();
      opening.current?.abort();
      window.clearTimeout(timer);
    };
  }, []);

  async function open() {
    if (opening.current) return;
    const controller = new AbortController();
    opening.current = controller;
    setBusy(true);
    setError("");
    try {
      const response = await protectedFetch(endpoint, {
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
      if (!controller.signal.aborted)
        setError("Couldn’t open Stripe. Please try again.");
    } finally {
      opening.current = null;
      setBusy(false);
    }
  }

  if (!summary?.linked)
    return error && !menu ? (
      <p className="mt-3 text-sm text-muted" role="alert">
        {error}
      </p>
    ) : null;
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
      {busy ? "Opening Stripe…" : "Manage billing"}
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
  return (
    <section className="my-4 rounded-xl border border-gold/30 bg-surface p-4 text-sm">
      <h2 className="font-semibold">Membership</h2>
      <p className="mt-1 text-muted">{membershipText(summary)}</p>
      {action}
      {message}
      <p className="mt-3 text-center text-xs text-muted">
        Opens the Stripe sandbox
      </p>
    </section>
  );
}
