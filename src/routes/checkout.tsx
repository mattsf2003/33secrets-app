import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, Clock3, LockKeyhole } from "lucide-react";
import type { StripeEmbeddedCheckout } from "@stripe/stripe-js";
import {
  checkoutEnabled,
  checkoutKey,
  checkoutRequest,
} from "@/lib/checkout-client";
import type { CheckoutState } from "@/lib/checkout";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { usd } from "@/lib/pricing";

export const Route = createFileRoute("/checkout")({
  head: () => ({
    meta: [
      { title: "Checkout | 33 SECRETS" },
      { name: "referrer", content: "no-referrer" },
      { name: "robots", content: "noindex" },
    ],
  }),
  component: CheckoutPage,
});

function CheckoutPage() {
  const { user, isPending } = useCurrentUserState();
  return (
    <main className="min-h-dvh bg-canvas text-fg">
      <header className="border-b border-white/10 bg-canvas">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-4 py-3 sm:px-10">
          <a href="/" className="flex items-center gap-2">
            <img
              src="/emblem-gloss.jpg"
              alt=""
              className="size-10 object-contain"
            />
            <span className="impact-title text-xl sm:text-2xl">33 Secrets</span>
          </a>
          <a
            href="/"
            className="flex min-h-11 items-center gap-1.5 text-sm text-muted hover:text-white"
          >
            <ArrowLeft className="size-4" />
            Back to advisor
          </a>
        </div>
      </header>
      <div className="mx-auto max-w-5xl px-4 py-6 sm:px-10 sm:py-10">
        {isPending ? (
          <p role="status">Checking your account…</p>
        ) : !user?.emailVerified ? (
          <SignIn verify={!!user} />
        ) : (
          <Checkout key={user.id} />
        )}
      </div>
    </main>
  );
}

function SignIn({ verify }: { verify: boolean }) {
  const [href, setHref] = useState("/login");
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("session_id");
    if (id && /^cs_test_[a-zA-Z0-9]+$/.test(id))
      setHref("/login?checkout=" + id);
  }, []);
  return (
    <div className="text-center">
      <h1 className="mb-5 text-2xl font-bold">
        {verify ? "Verify your email" : "Sign in"} to resume checkout
      </h1>
      <a href={href} className="text-gold-light underline">
        {verify ? "Verify email" : "Sign in"}
      </a>
    </div>
  );
}

function Checkout() {
  const [state, setState] = useState<CheckoutState>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const host = useRef<HTMLDivElement>(null);
  const polls = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    let checkout: StripeEmbeddedCheckout | undefined;
    let timeout: number | undefined;
    const refresh = () => {
      if (!controller.signal.aborted) setAttempt((n) => n + 1);
    };
    async function mount() {
      setError("");
      setReady(false);
      const sessionId = new URLSearchParams(window.location.search).get(
        "session_id",
      );
      if (!sessionId) {
        setError("Choose a membership plan to begin checkout.");
        return;
      }
      let data: CheckoutState;
      try {
        data = await checkoutRequest(
          { action: "status", sessionId },
          controller.signal,
        );
      } catch (err) {
        if (!controller.signal.aborted)
          setError(
            err instanceof Error ? err.message : "Couldn’t load checkout.",
          );
        return;
      }
      if (controller.signal.aborted) return;
      setState(data);
      if (data.status !== "open") {
        if (data.membership === "pending" && polls.current++ < 8)
          timeout = window.setTimeout(refresh, data.paid ? 3000 : 10000);
        return;
      }
      if (!checkoutEnabled || !data.clientSecret) {
        setError("Stripe sandbox checkout isn’t configured.");
        return;
      }
      let failure =
        "The checkout page couldn’t finish loading. Reload to resume your checkout.";
      try {
        const { loadStripe } = await import("@stripe/stripe-js/pure");
        if (controller.signal.aborted) return;
        failure =
          "Couldn’t connect to Stripe. Check your connection and reload checkout.";
        const stripe = await loadStripe(checkoutKey);
        if (controller.signal.aborted) return;
        if (!stripe) throw new Error();
        failure =
          "Stripe couldn’t open the payment form. Reload checkout to try again.";
        const instance = await stripe.createEmbeddedCheckoutPage({
          clientSecret: data.clientSecret,
          onComplete: refresh,
        });
        if (controller.signal.aborted || !host.current) {
          instance.destroy();
          return;
        }
        checkout = instance;
        checkout.mount(host.current);
        setReady(true);
        timeout = window.setTimeout(
          refresh,
          Math.max(3000, data.expiresAt * 1000 - Date.now() + 1000),
        );
      } catch {
        if (!controller.signal.aborted) setError(failure);
      }
    }
    void mount();
    return () => {
      controller.abort();
      window.clearTimeout(timeout);
      checkout?.destroy();
    };
  }, [attempt]);

  if (error || state?.status === "expired") {
    return (
      <div className="mx-auto max-w-lg rounded-2xl border border-white/15 bg-surface p-7 text-center">
        <h1 className="text-2xl font-bold">
          {error ? "Checkout unavailable" : "Checkout expired"}
        </h1>
        <p className="my-4 text-sm text-muted" role="alert">
          {error ||
            "Return to the advisor to review current plans and pricing."}
        </p>
        <div className="flex flex-wrap justify-center gap-4 text-sm font-semibold text-gold-light">
          {error && (
            <button
              className="min-h-11"
              onClick={() => window.location.reload()}
            >
              Reload checkout
            </button>
          )}
          <a
            href={"/#plans-" + (state?.plan ?? "annual")}
            className="flex min-h-11 items-center"
          >
            Review plans
          </a>
        </div>
      </div>
    );
  }
  if (state?.status === "complete") {
    const active = state.membership === "active";
    const inactive = state.membership === "inactive";
    const Icon = active ? CheckCircle2 : Clock3;
    return (
      <section
        className="mx-auto max-w-lg rounded-2xl border border-gold/30 bg-surface p-8 text-center"
        role="status"
      >
        <Icon className="mx-auto mb-5 size-10 text-gold-light" />
        <h1 className="text-2xl font-semibold">
          {active
            ? "Membership active"
            : inactive
              ? "Membership inactive"
              : state.paid
                ? "Test payment received"
                : "Payment processing"}
        </h1>
        <p className="mt-3 text-sm leading-relaxed text-muted">
          {active
            ? "Unlimited advisor replies are available on your account. This was a test payment. No real money was charged."
            : inactive
              ? "This subscription no longer provides unlimited replies. Your remaining free replies are still available."
              : state.paid
                ? "Your test payment was successful. We’re waiting for membership confirmation. You can return to the advisor without paying again."
                : "Stripe is confirming this payment. You can return to the advisor without submitting another payment."}
        </p>
        <a
          className="mt-6 inline-flex min-h-11 items-center rounded-full bg-gold-light px-6 font-bold text-black"
          href="/"
        >
          Return to advisor
        </a>
      </section>
    );
  }
  return (
    <>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
          Membership checkout
        </h1>
        <span className="flex items-center gap-2 text-xs font-medium text-gold-light">
          <LockKeyhole className="size-4" />
          Stripe sandbox · Test payments only
        </span>
      </div>
      {state && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gold/30 bg-surface px-5 py-4">
          <div>
            <h2 className="font-semibold">
              Unlimited · {state.plan === "monthly" ? "Monthly" : "Annual"}
            </h2>
            <p className="mt-1 text-sm text-muted">
              {usd(state.amount)} due today · Renews at {usd(state.renewal)} per{" "}
              {state.plan === "monthly" ? "month" : "year"} until canceled
            </p>
            <p className="mt-1 text-xs text-muted">
              Checkout expires at{" "}
              {new Date(state.expiresAt * 1000).toLocaleTimeString(undefined, {
                hour: "numeric",
                minute: "2-digit",
                timeZoneName: "short",
              })}
            </p>
          </div>
          <a
            className="text-sm font-medium text-gold-light underline underline-offset-4"
            href={"/#plans-" + state.plan}
          >
            Change plan
          </a>
        </div>
      )}
      {!ready && (
        <p role="status" className="py-8 text-center text-sm text-muted">
          Loading secure checkout…
        </p>
      )}
      <div
        className="overflow-hidden rounded-2xl border border-gold/30 bg-surface p-2 empty:hidden sm:p-5"
        ref={host}
      />
    </>
  );
}
