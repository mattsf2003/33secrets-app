import { protectedFetch } from "@/lib/auth/session-refresh";
import { useEffect, useState, type FormEvent } from "react";
import { Check, History, RotateCcw } from "lucide-react";
import {
  annualDetails,
  parsePrice,
  planCodes,
  publicPricing,
  usd,
  type PlanCode,
  type Pricing,
} from "@/lib/pricing";
import type { adminPricing } from "@/lib/pricing.server";
import { BillingEnvironment, LiveBillingReview } from "./billing-review";
import {
  pricingReview,
  reviewHeader,
  reviewedMode,
} from "@/lib/billing-review";
import { PlanOptions } from "./plan-options";

type Catalog = NonNullable<Awaited<ReturnType<typeof adminPricing>>>;
const endpoint = "/api/admin/pricing";
const label = { monthly: "Monthly", annual: "Annual" };
const date = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });

export function PricingSettings() {
  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [attempt, setAttempt] = useState(0);
  function reload() {
    setCatalog(undefined);
    setError("");
    setNotice("");
    setAttempt((n) => n + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await protectedFetch(endpoint, {
          cache: "no-store",
          signal: controller.signal,
        });
        const data = await response.json();
        if (response.ok) setCatalog(data);
        else setError(data.error ?? "Pricing is unavailable.");
      } catch {
        if (!controller.signal.aborted) setError("Couldn’t load pricing.");
      }
    }
    void load();
    return () => controller.abort();
  }, [attempt]);
  if (error)
    return (
      <p role="alert" className="text-sm text-red-300">
        {error}{" "}
        <button onClick={reload} className="underline">
          Retry
        </button>
      </p>
    );
  if (!catalog)
    return (
      <p role="status" className="text-sm text-muted">
        Loading pricing…
      </p>
    );
  return (
    <PricingEditor
      key={catalog.revision}
      catalog={catalog}
      reload={reload}
      notice={notice}
      onPublish={(updated, message) => {
        setCatalog(updated);
        setNotice(message);
      }}
      clearNotice={() => setNotice("")}
    />
  );
}

function PricingEditor({
  catalog,
  reload,
  notice,
  onPublish,
  clearNotice,
}: {
  catalog: Catalog;
  reload: () => void;
  notice: string;
  onPublish: (updated: Catalog, message: string) => void;
  clearNotice: () => void;
}) {
  const { pricing, revision } = catalog;
  const initial = {
    monthly: (pricing.monthly.amount / 100).toFixed(2),
    annual: (pricing.annual.amount / 100).toFixed(2),
  };
  const [amounts, setAmounts] = useState(initial);
  const [enabled, setEnabled] = useState({
    monthly: pricing.monthly.enabled,
    annual: pricing.annual.enabled,
  });
  const [selected, setSelected] = useState<PlanCode>("annual");
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [pending, setPending] = useState<Pricing>();
  const [saving, setSaving] = useState(false);
  const monthly = parsePrice(amounts.monthly);
  const annual = parsePrice(amounts.annual);
  const draft: Pricing | null =
    monthly !== null && annual !== null
      ? {
          monthly: { amount: monthly, enabled: enabled.monthly },
          annual: { amount: annual, enabled: enabled.annual },
        }
      : null;
  const changed =
    !draft ||
    planCodes.some(
      (code) =>
        draft[code].amount !== pricing[code].amount ||
        enabled[code] !== pricing[code].enabled,
    );
  const archivePending = catalog.history.some((price) => !price.archived);
  const details =
    draft && enabled.annual
      ? annualDetails(
          draft.annual.amount,
          enabled.monthly ? draft.monthly.amount : undefined,
        )
      : null;
  function edited() {
    if (!stale) setError("");
    clearNotice();
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || saving || stale || (!changed && !archivePending)) return;
    if (catalog.live) setPending(draft);
    else void publish(draft);
  }
  async function publish(next: Pricing) {
    if (saving || stale) return;
    setPending(undefined);
    setSaving(true);
    edited();
    try {
      const response = await protectedFetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [reviewHeader]: reviewedMode(catalog.live),
        },
        body: JSON.stringify({ revision, ...next }),
      });
      const data = await response.json();
      if (!response.ok) {
        setStale([401, 403, 409, 503].includes(response.status));
        setError(
          data.error ??
            "Couldn’t publish prices. Reload pricing and try again.",
        );
        return;
      }
      onPublish(
        data,
        data.archivePending
          ? ""
          : !changed
            ? "Old prices archived."
            : catalog.live
              ? "Live pricing published."
              : "Sandbox pricing saved.",
      );
    } catch {
      setError(
        "Couldn’t confirm the change. Reload pricing to check the published amounts.",
      );
      setStale(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <BillingEnvironment live={catalog.live} />
      {pending && (
        <LiveBillingReview
          review={pricingReview(pricing, pending)}
          cancel={() => setPending(undefined)}
          confirm={() => void publish(pending)}
        />
      )}
      <div className="grid items-start gap-6 md:grid-cols-[1.25fr_1fr]">
        <form
          onSubmit={save}
          className="min-w-0 rounded-2xl border border-white/15 bg-surface"
        >
          <div className="p-5 sm:p-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-xl font-semibold">Subscription pricing</h2>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-muted">
              Set the full amount billed in USD. Changes apply to new
              subscriptions. Existing members keep their rates.
            </p>
            {planCodes.map((code) => (
              <div key={code} className="mt-6">
                <div className="flex items-center justify-between gap-2">
                  <label
                    htmlFor={code + "-price"}
                    className="text-sm font-semibold"
                  >
                    {label[code]} price
                  </label>
                  <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm text-muted">
                    <input
                      aria-label={"Offer " + code + " plan"}
                      type="checkbox"
                      checked={enabled[code]}
                      disabled={saving || stale}
                      className="size-4 accent-gold-light"
                      onChange={(e) => {
                        edited();
                        setEnabled({ ...enabled, [code]: e.target.checked });
                      }}
                    />
                    Offer plan
                  </label>
                </div>
                <div className="flex h-12 items-center gap-2 rounded-xl border border-white/25 bg-canvas px-4 focus-within:border-gold">
                  <span className="text-muted">$</span>
                  <input
                    id={code + "-price"}
                    inputMode="decimal"
                    required
                    disabled={saving || stale}
                    value={amounts[code]}
                    aria-invalid={parsePrice(amounts[code]) === null}
                    className="min-w-0 grow bg-transparent text-lg font-semibold tabular-nums outline-none focus-visible:outline-none"
                    onChange={(e) => {
                      edited();
                      setAmounts({ ...amounts, [code]: e.target.value });
                    }}
                  />
                  <span className="shrink-0 text-sm text-muted">
                    per {code === "annual" ? "year" : "month"}
                  </span>
                </div>
                {parsePrice(amounts[code]) === null && (
                  <p className="mt-2 text-sm text-red-300" role="alert">
                    Enter $0.50 to $999,999.99 with up to two decimal places.
                  </p>
                )}
              </div>
            ))}
            {!enabled.monthly && !enabled.annual && (
              <p role="status" className="mt-4 text-sm text-gold-light">
                Saving will hide both plans from new visitors.
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-white/10 px-5 py-4 sm:px-7">
            <button
              className="btn-crimson min-h-11 rounded-full px-5 text-xs hover:brightness-110 disabled:opacity-55"
              disabled={
                saving || stale || !draft || (!changed && !archivePending)
              }
            >
              {saving
                ? "Saving…"
                : archivePending && !changed
                  ? "Retry archive"
                  : "Save changes"}
            </button>
            {changed && !stale && (
              <button
                className="flex min-h-11 items-center gap-2 text-sm text-muted hover:text-white"
                type="button"
                disabled={saving}
                onClick={() => {
                  edited();
                  setAmounts(initial);
                  setEnabled({
                    monthly: pricing.monthly.enabled,
                    annual: pricing.annual.enabled,
                  });
                }}
              >
                <RotateCcw className="size-3.5" />
                Discard
              </button>
            )}
            {notice && (
              <span
                className="flex gap-1.5 text-sm text-gold-light"
                role="status"
              >
                <Check className="size-4" />
                {notice}
              </span>
            )}
            {archivePending && (
              <p role="alert" className="text-sm text-gold-light">
                Current rates are published. An older price still needs to be
                archived in Stripe.
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-red-300">
                {error}{" "}
                <button type="button" onClick={reload} className="underline">
                  Reload pricing
                </button>
              </p>
            )}
          </div>
        </form>
        <aside className="min-w-0">
          <div className="overflow-hidden rounded-2xl border border-gold/30 bg-canvas">
            <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-surface px-5 py-4">
              <h2 className="font-semibold">Regular price preview</h2>
              <span className="text-xs text-muted">
                {changed ? "Unsaved" : "Published"}
              </span>
            </div>
            <div className="p-4 sm:p-5">
              {draft ? (
                <PlanOptions
                  plans={publicPricing(draft)}
                  selected={selected}
                  onSelect={setSelected}
                />
              ) : (
                <p className="text-sm text-muted">
                  Enter valid prices to see the preview.
                </p>
              )}
              {details && details.savings > 0 && (
                <p className="mt-4 text-sm text-gold-light">
                  Annual members save {usd(details.savings)} a year.
                </p>
              )}
            </div>
          </div>
          <p className="mt-4 break-words text-sm leading-relaxed text-muted">
            Last published {date(catalog.updatedAt)}
            {catalog.updatedBy && " by " + catalog.updatedBy}.
          </p>
        </aside>
      </div>
      {catalog.history.length > 0 && (
        <details className="mt-7 border-t border-white/15 text-sm">
          <summary className="cursor-pointer py-4 font-semibold">
            <History className="mx-2 inline size-4 text-gold-light" />
            Previous prices
          </summary>
          {catalog.history.map((item, i) => (
            <div
              key={i}
              className="flex flex-wrap justify-between gap-2 border-t border-white/10 py-3 text-muted"
            >
              <span>
                {label[item.code]} · {usd(item.amount)}
              </span>
              <span>Published {date(item.createdAt)}</span>
              <span>{item.archived ? "Archived" : "Archive pending"}</span>
            </div>
          ))}
        </details>
      )}
    </>
  );
}
