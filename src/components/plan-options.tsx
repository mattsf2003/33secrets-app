import { Check, TicketPercent } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { codePattern, normalizeCode, type Offers } from "@/lib/promotions";
import { displayedTerms, type BillingQuote } from "@/lib/checkout";
import { checkoutRequest } from "@/lib/checkout-client";
import { billingLabels, paymentTerms } from "@/lib/billing-messages";
import { cn } from "@/lib/cn";
import {
  annualDetails,
  usd,
  type PublicPricing,
  type PlanCode,
} from "@/lib/pricing";

export function PlanOptions({
  plans,
  offers,
  selected,
  onSelect,
}: {
  plans: PublicPricing;
  offers?: Offers;
  selected: PlanCode;
  onSelect: (plan: PlanCode) => void;
}) {
  const available = (["annual", "monthly"] as const).filter(
    (code) => plans[code] !== undefined,
  );
  if (!available.length)
    return (
      <p className="py-6 text-sm text-muted">
        No membership plans are available right now.
      </p>
    );
  return (
    <div className="grid gap-3">
      {available.map((code) => {
        const regular = plans[code]!;
        const offer = offers?.[code];
        const amount = offer?.amount ?? regular;
        const unit = code === "annual" ? "year" : "month";
        const on =
          code === (plans[selected] === undefined ? available[0] : selected);
        const annual =
          code === "annual" ? annualDetails(amount, plans.monthly) : null;
        return (
          <button
            key={code}
            type="button"
            aria-pressed={on}
            onClick={() => onSelect(code)}
            className={cn(
              "rounded-2xl border px-3 py-3.5 text-left font-sans normal-case tracking-normal",
              on
                ? "border-[#E8C66A] bg-[#2A2416] shadow-[0_0_0_1px_rgba(232,198,106,0.45),0_0_22px_rgba(212,175,55,0.28)]"
                : "border-[#3A3A40] bg-[#141418] hover:border-white/40",
            )}
          >
            <span className="flex items-start gap-3">
              <span
                aria-hidden="true"
                className={cn(
                  "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full",
                  on
                    ? "bg-[#E8C66A] text-black"
                    : "border border-[#6A6A70] bg-transparent",
                )}
              >
                {on && <Check className="size-3" strokeWidth={3} />}
              </span>
              <span className="min-w-0 grow">
                <span className="flex flex-wrap items-center justify-between gap-1">
                  <span
                    className={cn(
                      "text-xs font-semibold uppercase tracking-[0.14em]",
                      on ? "text-gold-light" : "text-muted",
                    )}
                  >
                    {code}
                  </span>
                  {offer ? (
                    <span className="rounded-md bg-[#A30814] px-2 py-1 text-[10px] font-bold uppercase tracking-wide text-white">
                      {offer.byCode ? "Code" : "Sale"} · {offer.discount}
                    </span>
                  ) : (
                    !offers?.monthly &&
                    !!annual?.percent && (
                      <span className="rounded-md bg-[#A30814] px-2 py-1 text-[10px] font-semibold tracking-wide text-white">
                        BEST VALUE • SAVE {annual.percent}%
                      </span>
                    )
                  )}
                </span>
                {offer ? (
                  <>
                    <span className="mt-1 block text-xl font-bold text-white">
                      {usd(amount)}{" "}
                      <span className="text-sm font-normal text-muted">
                        {offer.duration === "once"
                          ? "first " + unit
                          : "/ " + unit}{" "}
                        <s>{usd(regular)}</s>
                      </span>
                    </span>
                    <span className="block text-sm text-muted">
                      {offer.duration === "once"
                        ? "Renews at " + usd(regular) + " per " + unit
                        : "Discount includes renewals"}
                    </span>
                    <span className="mt-1 block text-xs leading-relaxed break-words text-gold-light">
                      {offer.name} · Ends{" "}
                      {new Date(offer.endsAt * 1000).toLocaleString(undefined, {
                        month: "short",
                        day: "numeric",
                        year: "numeric",
                        hour: "numeric",
                        minute: "2-digit",
                        timeZoneName: "short",
                      })}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="mt-1 block text-xl font-bold text-white">
                      {annual && amount % 12 !== 0 && "≈ "}
                      {usd(annual?.monthlyEquivalent ?? amount)}{" "}
                      <span className="text-base font-semibold text-muted">
                        / mo
                      </span>
                    </span>
                    {annual && (
                      <span className="mt-0.5 block text-sm text-muted">
                        {usd(amount)} billed annually
                      </span>
                    )}
                  </>
                )}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

const returnCodeKey = "33secrets-login-promo";
function returnCode() {
  try {
    return sessionStorage.getItem(returnCodeKey) ?? "";
  } catch {
    return "";
  }
}
function saveReturnCode(code: string) {
  try {
    if (code) sessionStorage.setItem(returnCodeKey, code);
    else sessionStorage.removeItem(returnCodeKey);
  } catch {
    /* Sign-in still works if storage is disabled. */
  }
}

export function MembershipPlans({
  initialPlan,
  needsSignIn,
  needsVerification,
  beforeLeave,
}: {
  initialPlan: PlanCode;
  needsSignIn: boolean;
  needsVerification: boolean;
  beforeLeave: () => void;
}) {
  const [selected, setSelected] = useState(initialPlan);
  const [plans, setPlans] = useState<BillingQuote>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [code, setCode] = useState(returnCode);
  const [input, setInput] = useState(code);
  const [open, setOpen] = useState(!!code);
  const [starting, setStarting] = useState(false);
  const pendingCheckout = useRef<AbortController | null>(null);
  const [checkoutError, setCheckoutError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    saveReturnCode("");
    return () => pendingCheckout.current?.abort();
  }, []);
  useEffect(() => {
    let stopped = false;
    let timer: number;
    let controller: AbortController | undefined;
    async function load() {
      window.clearTimeout(timer);
      controller?.abort();
      const current = (controller = new AbortController());
      let delay = 60000;
      try {
        const response = await fetch("/api/plans", {
          signal: current.signal,
          cache: "no-store",
          ...(code
            ? {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ code }),
              }
            : {}),
        });
        if (!response.ok) throw new Error();
        const quote: BillingQuote = await response.json();
        if (current.signal.aborted) return;
        setPlans(quote);
        setFailed(false);
        if (quote.refreshAfter)
          delay = Math.min(delay, quote.refreshAfter * 1000);
      } catch {
        if (!current.signal.aborted) setFailed(true);
      } finally {
        if (!stopped && !current.signal.aborted) {
          setBusy(false);
          timer = window.setTimeout(load, delay);
        }
      }
    }
    void load();
    window.addEventListener("focus", load);
    return () => {
      stopped = true;
      controller?.abort();
      window.clearTimeout(timer);
      window.removeEventListener("focus", load);
    };
  }, [code, retry]);
  function apply(next: string) {
    setCheckoutError("");
    setInput(next);
    setCode(next);
    setRetry((n) => n + 1);
    setBusy(true);
  }
  if (failed)
    return (
      <p role="alert" className="py-4 text-sm text-muted">
        Membership pricing is temporarily unavailable.{" "}
        <button
          className="text-gold-light underline"
          onClick={() => {
            setCode("");
            setInput("");
            setRetry((n) => n + 1);
          }}
        >
          {code ? "Retry without a code" : "Retry"}
        </button>
      </p>
    );
  if (!plans)
    return (
      <p className="py-4 text-sm text-muted" role="status">
        Loading plans…
      </p>
    );
  const choice =
    plans[selected] !== undefined
      ? selected
      : plans.annual !== undefined
        ? "annual"
        : "monthly";
  const applied = plans.codeStatus === "applied";
  const offer = plans.offers?.[choice];
  const covers = offer?.byCode;
  const regular = plans[choice];
  const amount = offer?.amount ?? regular;
  async function begin() {
    if (!plans || busy || starting || pendingCheckout.current) return;
    if (needsSignIn || needsVerification) {
      beforeLeave();
      saveReturnCode(applied ? code : "");
      window.location.assign("/login?plan=" + choice);
      return;
    }
    const request = new AbortController();
    pendingCheckout.current = request;
    setStarting(true);
    setCheckoutError("");
    try {
      const { sessionId } = await checkoutRequest(
        {
          action: "start",
          plan: choice,
          code: covers ? code : null,
          terms: displayedTerms(plans, choice),
        },
        request.signal,
      );
      if (request.signal.aborted) return;
      beforeLeave();
      saveReturnCode(covers ? code : "");
      window.location.assign(
        "/checkout?session_id=" + encodeURIComponent(sessionId),
      );
    } catch (error) {
      if (request.signal.aborted) return;
      pendingCheckout.current = null;
      setCheckoutError(
        error instanceof Error ? error.message : "Checkout is unavailable.",
      );
      setStarting(false);
      setRetry((n) => n + 1);
    }
  }
  return (
    <fieldset disabled={starting} className="min-w-0">
      <PlanOptions
        plans={plans}
        offers={plans.offers}
        selected={choice}
        onSelect={(plan) => {
          setSelected(plan);
          setCheckoutError("");
        }}
      />
      {plans[choice] !== undefined && (
        <>
          {open ? (
            <div className="mt-3">
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!busy && codePattern.test(normalizeCode(input)))
                    apply(normalizeCode(input));
                }}
              >
                <input
                  type="text"
                  autoComplete="off"
                  aria-label="Promo code"
                  placeholder="Promo code"
                  value={input}
                  maxLength={32}
                  onChange={(e) => setInput(e.target.value)}
                  disabled={busy || applied}
                  className="h-11 min-w-0 flex-1 rounded-lg border border-white/25 bg-canvas px-3 text-base text-white uppercase placeholder:normal-case"
                />
                {applied ? (
                  <button
                    type="button"
                    disabled={busy}
                    className="px-2 text-sm font-semibold text-gold-light"
                    onClick={() => apply("")}
                  >
                    Remove
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={busy || !codePattern.test(normalizeCode(input))}
                    className="px-2 text-sm font-semibold text-gold-light disabled:opacity-50"
                  >
                    Apply
                  </button>
                )}
              </form>
              <p
                role="status"
                className="mt-1.5 text-xs leading-relaxed text-muted"
              >
                {busy
                  ? "Checking prices…"
                  : applied
                    ? covers
                      ? "Code applied to this plan."
                      : "Code applies to the " +
                        (choice === "annual" ? "monthly" : "annual") +
                        " plan only."
                    : code === normalizeCode(input) &&
                        plans.codeStatus === "invalid"
                      ? "This promo code is invalid, expired or unavailable for these plans."
                      : code === normalizeCode(input) &&
                          plans.codeStatus === "better-sale"
                        ? "The current sale already gives you the best price."
                        : "One discount per plan. The larger saving applies."}
              </p>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setOpen(true)}
              className="mt-2 flex min-h-10 items-center gap-2 text-sm text-gold-light"
            >
              <TicketPercent className="size-4" />
              Have a promo code?
            </button>
          )}
          {regular !== undefined && amount !== undefined && (
            <p
              className="mt-2 text-sm leading-relaxed text-muted"
              aria-live="polite"
            >
              {paymentTerms(
                choice,
                amount,
                offer?.duration === "forever" ? amount : regular,
              )}
            </p>
          )}
          <button
            type="button"
            disabled={busy || starting}
            className="mt-2 h-12 w-full rounded-xl bg-[#E8C66A] font-sans text-base font-bold text-black disabled:opacity-60"
            onClick={begin}
          >
            {starting
              ? "Opening checkout…"
              : needsSignIn
                ? "Sign in to continue"
                : needsVerification
                  ? "Verify email to continue"
                  : "Continue to checkout"}
          </button>
          {checkoutError && (
            <p role="alert" className="mt-3 text-center text-sm text-red-200">
              {checkoutError}
            </p>
          )}
          <p className="mt-3 text-center text-xs text-muted">
            {billingLabels(plans.live).checkout}
          </p>
        </>
      )}
    </fieldset>
  );
}
