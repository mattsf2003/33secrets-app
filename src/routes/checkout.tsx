import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, CheckCircle2, Clock3, LockKeyhole } from "lucide-react";
import type { StripeEmbeddedCheckout } from "@stripe/stripe-js";
import { checkoutRequest } from "@/lib/checkout-client";
import { checkoutIdPattern, type CheckoutState } from "@/lib/checkout";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import {
  billingLabels,
  checkoutMessage,
  paymentTerms,
  unknownPayment,
} from "@/lib/billing-messages";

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
    if (id && checkoutIdPattern.test(id)) setHref("/login?checkout=" + id);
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
  const [statusUnknown, setStatusUnknown] = useState(false);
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
      setStatusUnknown(false);
      const sessionId = new URLSearchParams(window.location.search).get(
        "session_id",
      );
      if (!sessionId || !checkoutIdPattern.test(sessionId)) {
        setError("Choose a membership plan to begin checkout.");
        return;
      }
      let data: CheckoutState;
      try {
        data = await checkoutRequest(
          { action: "status", sessionId },
          controller.signal,
        );
      } catch {
        if (!controller.signal.aborted) {
          setStatusUnknown(true);
          setError(unknownPayment);
        }
        return;
      }
      if (controller.signal.aborted) return;
      setState(data);
      if (data.status !== "open") {
        if (
          data.membership === "pending" &&
          !data.paymentFailed &&
          polls.current++ < 8
        )
          timeout = window.setTimeout(refresh, data.paid ? 3000 : 10000);
        return;
      }
      if (!data.publishableKey || !data.clientSecret) {
        setError(
          "The payment form is temporarily unavailable. Please try again shortly.",
        );
        return;
      }
      let failure =
        "The checkout page couldn’t finish loading. Reload to resume your checkout.";
      try {
        const { loadStripe } = await import("@stripe/stripe-js/pure");
        if (controller.signal.aborted) return;
        failure =
          "Couldn’t connect to Stripe. Check your connection and reload checkout.";
        const stripe = await loadStripe(data.publishableKey);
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
          {statusUnknown
            ? "Payment status unavailable"
            : error
              ? "Checkout unavailable"
              : "Checkout expired"}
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
              {statusUnknown ? "Check again" : "Reload checkout"}
            </button>
          )}
          <a
            href={
              statusUnknown ? "/login" : "/#plans-" + (state?.plan ?? "annual")
            }
            className="flex min-h-11 items-center"
          >
            {statusUnknown ? "View account" : "Review plans"}
          </a>
        </div>
      </div>
    );
  }
  if (state?.status === "complete") {
    const active = state.membership === "active";
    const { title, message } = checkoutMessage(state);
    const reviewBilling =
      state.paymentFailed ||
      state.membership === "overdue" ||
      state.membership === "paused";
    const Icon = active ? CheckCircle2 : Clock3;
    return (
      <section
        className="mx-auto max-w-lg rounded-2xl border border-gold/30 bg-surface p-8 text-center"
        role="status"
      >
        <Icon className="mx-auto mb-5 size-10 text-gold-light" />
        <h1 className="text-2xl font-semibold">{title}</h1>
        <p className="mt-3 text-sm leading-relaxed text-muted">{message}</p>
        {reviewBilling && (
          <a
            className="mt-4 block text-sm text-gold-light underline"
            href="/login"
          >
            View account
          </a>
        )}
        {state.membership === "pending" && !state.paymentFailed && (
          <button
            type="button"
            className="mx-auto mt-4 block min-h-11 text-sm text-gold-light underline"
            onClick={() => {
              polls.current = 0;
              setAttempt((n) => n + 1);
            }}
          >
            Check status again
          </button>
        )}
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
          {state
            ? billingLabels(state.live).checkout
            : "Checking payment details…"}
        </span>
      </div>
      {state && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gold/30 bg-surface px-5 py-4">
          <div>
            <h2 className="font-semibold">
              Unlimited · {state.plan === "monthly" ? "Monthly" : "Annual"}
            </h2>
            <p className="mt-1 text-sm text-muted">
              {paymentTerms(state.plan, state.amount, state.renewal)}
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
