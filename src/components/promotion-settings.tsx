import { protectedFetch } from "@/lib/auth/session-refresh";
import { useEffect, useState, type FormEvent } from "react";
import { Plus, Tag, TicketPercent } from "lucide-react";
import {
  planCodes,
  parsePrice,
  publicPricing,
  type PlanCode,
  type Pricing,
} from "@/lib/pricing";
import {
  codePattern,
  discountLabel,
  normalizeCode,
  offerFor,
  promotionTimeline,
  applies,
  type AdminPromotion,
  type Terms,
  type Offers,
} from "@/lib/promotions";
import { BillingEnvironment, LiveBillingReview } from "./billing-review";
import { formatBillingDate } from "@/lib/billing-date";
import {
  promotionReview,
  reviewHeader,
  reviewedMode,
  type PromotionChange,
} from "@/lib/billing-review";
import { PlanOptions } from "./plan-options";

type Catalog = { live: boolean; items: AdminPromotion[]; pricing: Pricing };
const endpoint = "/api/admin/promotions";
const panel = "rounded-2xl border border-white/15 bg-surface";
const field =
  "mt-1.5 block h-11 w-full min-w-0 rounded-xl border border-white/20 bg-canvas px-3 text-base font-normal text-white focus:border-gold-light";
const primary =
  "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full bg-gold-light px-5 text-sm font-bold text-black disabled:opacity-40";
const scopes = { both: "Both plans", monthly: "Monthly", annual: "Annual" };
const now = () => Math.floor(Date.now() / 1000);
function localDate(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
}

export function PromotionSettings() {
  const [data, setData] = useState<Catalog>();
  const [creating, setCreating] = useState(false);
  const [review, setReview] = useState<PromotionChange>();
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(now);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setTick(now()), 10000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    protectedFetch(endpoint, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok) {
          setError(
            result.error ??
              "Couldn’t load promotions. Check Stripe pricing and retry.",
          );
          return;
        }
        setData(result);
        setCreating(!result.items.length);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("Couldn’t load promotions. Check Stripe pricing and retry.");
      });
    return () => controller.abort();
  }, [refresh]);
  function submit(body: PromotionChange) {
    if (busy || !data) return;
    if (data.live) setReview(body);
    else void publish(body);
  }
  async function publish(body: PromotionChange) {
    if (busy || !data) return;
    setReview(undefined);
    setError("");
    setMessage("");
    setBusy(true);
    setConfirm("");
    try {
      const response = await protectedFetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [reviewHeader]: reviewedMode(data.live),
        },
        body: JSON.stringify(body),
      });
      const result = await response.json();
      if (result.items) {
        setData(result);
        setCreating(false);
        setTick(now());
      }
      if (!response.ok)
        setError(result.error ?? "Couldn’t save this promotion.");
      else
        setMessage(
          body.action === "end"
            ? "Promotion ended."
            : body.action === "retry"
              ? "Stripe sync complete."
              : body.startsAt && body.startsAt > now()
                ? "Promotion scheduled."
                : "Promotion started.",
        );
    } catch {
      setError(
        "Couldn’t confirm the change. Reload to check the current offers.",
      );
    } finally {
      setBusy(false);
    }
  }
  const rows =
    data?.items.map((p) => ({ p, ...promotionTimeline(p, tick) })) ?? [];
  const current = rows.filter((row) => !row.past);
  const previous = rows.filter((row) => row.past);
  function item({ p, label, dates, past }: (typeof rows)[number]) {
    const pending = p.status === "ending" || label === "Sync pending";
    const Icon = p.code ? TicketPercent : Tag;
    return (
      <article
        key={p.id}
        className={
          panel + " flex flex-wrap items-center justify-between gap-4 p-5"
        }
      >
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Icon className="size-4 shrink-0 text-gold-light" />
            <h3 className="font-semibold [overflow-wrap:anywhere]">{p.name}</h3>
            <span
              className={
                "rounded-full px-2.5 py-1 text-xs font-medium " +
                (label === "Active"
                  ? "bg-emerald-400/10 text-emerald-300"
                  : label === "Ended early"
                    ? "bg-gold/10 text-gold-light"
                    : pending
                      ? "bg-red-400/10 text-red-200"
                      : "bg-white/10 text-muted")
              }
            >
              {label}
            </span>
          </div>
          <p className="mt-2 text-sm leading-relaxed break-words">
            {p.code ? (
              <strong className="text-gold-light">{p.code}</strong>
            ) : (
              "Automatic"
            )}{" "}
            · {discountLabel(p)} · {scopes[p.scope]} ·{" "}
            {p.duration === "once" ? "First payment" : "Every payment"}
          </p>
          <dl className="mt-2 space-y-1 text-xs leading-relaxed text-muted [overflow-wrap:anywhere]">
            {dates.map((date) => (
              <div key={date.label} className="flex flex-wrap gap-x-1">
                <dt>{date.label}</dt>
                <dd>{formatBillingDate(date.at)}</dd>
              </div>
            ))}
          </dl>
        </div>
        {!past && (
          <div className="flex flex-wrap items-center gap-4 text-sm">
            {pending && (
              <button
                className="min-h-10 text-gold-light"
                disabled={busy}
                onClick={() => submit({ action: "retry", id: p.id })}
              >
                Retry sync
              </button>
            )}
            {["Scheduled", "Active", "Sync pending"].includes(label) &&
              (confirm === p.id ? (
                <>
                  <button
                    className="min-h-10 text-red-300"
                    disabled={busy}
                    onClick={() => submit({ action: "end", id: p.id })}
                  >
                    Confirm end
                  </button>
                  <button disabled={busy} onClick={() => setConfirm("")}>
                    Cancel
                  </button>
                </>
              ) : (
                <button
                  className="min-h-10 text-muted hover:text-white"
                  disabled={busy}
                  onClick={() =>
                    data?.live
                      ? submit({ action: "end", id: p.id })
                      : setConfirm(p.id)
                  }
                >
                  End early
                </button>
              ))}
          </div>
        )}
      </article>
    );
  }
  return (
    <section>
      {data && <BillingEnvironment live={data.live} />}
      {data && review && (
        <LiveBillingReview
          review={promotionReview(review, data.items, tick)}
          cancel={() => setReview(undefined)}
          confirm={() => void publish(review)}
        />
      )}
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">
            Sales and promotions
          </h2>
          <p className="mt-1 text-sm text-muted">
            Times in {Intl.DateTimeFormat().resolvedOptions().timeZone}
          </p>
        </div>
        {data && !creating && (
          <button
            className={primary}
            disabled={busy}
            onClick={() => {
              setCreating(true);
              setMessage("");
              setConfirm("");
              setError("");
            }}
          >
            <Plus className="size-4" />
            New promotion
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="mb-4 text-sm text-red-300">
          {error}{" "}
          <button
            className="underline"
            onClick={() => {
              setError("");
              setData(undefined);
              setReview(undefined);
              setConfirm("");
              setRefresh((n) => n + 1);
            }}
          >
            Reload
          </button>
        </p>
      )}
      {message && (
        <p className="mb-4 text-sm text-gold-light" role="status">
          {message}
        </p>
      )}
      {!data && !error && <p role="status">Loading promotions…</p>}
      {data && creating && (
        <Editor
          pricing={data.pricing}
          busy={busy}
          cancel={
            data.items.length
              ? () => {
                  setCreating(false);
                  setError("");
                }
              : undefined
          }
          save={submit}
        />
      )}
      {current.length > 0 && (
        <div className="space-y-3">{current.map(item)}</div>
      )}
      {previous.length > 0 && (
        <details className="mt-6">
          <summary className="cursor-pointer text-sm font-semibold text-muted">
            Past promotions ({previous.length})
          </summary>
          <div className="mt-4 space-y-3">{previous.map(item)}</div>
        </details>
      )}
    </section>
  );
}

function Editor({
  pricing,
  busy,
  cancel,
  save,
}: {
  pricing: Pricing;
  busy: boolean;
  cancel?(): void;
  save: (
    data: Omit<Terms, "startsAt"> & {
      startsAt: number | null;
      action: "create";
    },
  ) => void;
}) {
  const [name, setName] = useState("");
  const [coded, setCoded] = useState(false);
  const [code, setCode] = useState("");
  const [scope, setScope] = useState<Terms["scope"]>("both");
  const [duration, setDuration] = useState<Terms["duration"]>("once");
  const [kind, setKind] = useState<Terms["kind"]>("percent");
  const [value, setValue] = useState("20");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState(() =>
    localDate(new Date(Date.now() + 7 * 86400000)),
  );
  const [selected, setSelected] = useState<PlanCode>("annual");
  const startsAt = start ? Math.floor(Date.parse(start) / 1000) : null;
  const endsAt = Math.floor(Date.parse(end) / 1000);
  const discount =
    kind === "fixed"
      ? parsePrice(value)
      : /^\d{1,2}$/.test(value)
        ? Number(value)
        : null;
  const terms: Terms = {
    name: name.trim() || "Sale preview",
    code: coded ? normalizeCode(code) : null,
    scope,
    duration,
    kind,
    value: discount ?? 0,
    startsAt: startsAt ?? now(),
    endsAt,
  };
  const offers: Offers = {};
  const plans = publicPricing(pricing);
  let invalidAmount = !discount;
  for (const plan of planCodes) {
    if (!applies(terms, plan)) continue;
    const offer = offerFor(terms, plan, pricing[plan].amount);
    if (!offer) invalidAmount = true;
    else if (plans[plan]) offers[plan] = offer;
  }
  const error = invalidAmount
    ? kind === "percent"
      ? "Enter 1–99%. Leave at least $0.50 on each plan."
      : "Enter at least $0.50 and leave $0.50 on each plan."
    : !endsAt || endsAt <= Math.max(terms.startsAt, now())
      ? "Choose an end after the start and in the future."
      : coded && !codePattern.test(terms.code!)
        ? "Use 3–32 letters, numbers or dashes, starting with a letter or number."
        : "";
  function submit(e: FormEvent) {
    e.preventDefault();
    if (error || busy || !name.trim()) return;
    save({ ...terms, action: "create", startsAt });
  }
  return (
    <div className="mb-7 grid items-start gap-6 md:grid-cols-[1.25fr_1fr]">
      <form onSubmit={submit} className={panel + " min-w-0 p-5 sm:p-6"}>
        <fieldset
          disabled={busy}
          className="min-w-0 space-y-4 text-sm font-medium"
        >
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-canvas p-1">
            {["Automatic sale", "Promo code"].map((title, i) => (
              <button
                key={title}
                type="button"
                aria-pressed={coded === !!i}
                onClick={() => setCoded(!!i)}
                className="min-h-10 rounded-lg text-muted aria-pressed:bg-gold/15 aria-pressed:text-gold-light"
              >
                {title}
              </button>
            ))}
          </div>
          <label className="block">
            Promotion name
            <input
              id="promotion-name"
              required
              placeholder="Black Friday"
              value={name}
              maxLength={40}
              onChange={(e) => setName(e.target.value)}
              className={field}
            />
          </label>
          {coded && (
            <label className="block">
              Customer code
              <input
                required
                id="promotion-code"
                placeholder="SAVE20"
                value={code}
                maxLength={32}
                onChange={(e) => setCode(normalizeCode(e.target.value))}
                className={field}
              />
            </label>
          )}
          <div className="grid grid-cols-2 gap-3">
            <label>
              Discount type
              <select
                className={field}
                value={kind}
                onChange={(e) => setKind(e.target.value as Terms["kind"])}
              >
                <option value="percent">Percent</option>
                <option value="fixed">USD</option>
              </select>
            </label>
            <label>
              {kind === "percent" ? "Percent off" : "Dollars off"}
              <input
                id="promotion-discount"
                inputMode="decimal"
                required
                className={field}
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </label>
          </div>
          <div className="grid gap-3 min-[490px]:grid-cols-2 md:grid-cols-1 lg:grid-cols-2">
            <label>
              Eligible plans
              <select
                id="promotion-scope"
                value={scope}
                className={field}
                onChange={(e) => setScope(e.target.value as Terms["scope"])}
              >
                {Object.entries(scopes).map(([key, text]) => (
                  <option value={key} key={key}>
                    {text}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Applies to
              <select
                value={duration}
                className={field}
                onChange={(e) =>
                  setDuration(e.target.value as Terms["duration"])
                }
              >
                <option value="once">First payment</option>
                <option value="forever">Every payment</option>
              </select>
            </label>
          </div>
          <label className="block">
            Starts{" "}
            <span className="text-xs font-normal text-muted">
              · Leave blank to start now
            </span>
            <input
              id="promotion-start"
              type="datetime-local"
              value={start}
              onChange={(e) => setStart(e.target.value)}
              className={field}
            />
          </label>
          <label className="block">
            Ends
            <input
              required
              id="promotion-end"
              type="datetime-local"
              value={end}
              onChange={(e) => setEnd(e.target.value)}
              className={field}
            />
          </label>
          {error && (
            <p role="alert" className="text-xs text-red-200">
              {error}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-4 pt-1">
            <button
              type="submit"
              className={primary}
              disabled={!!error || !name.trim()}
            >
              {busy
                ? "Saving…"
                : terms.startsAt > now()
                  ? "Schedule promotion"
                  : "Start promotion"}
            </button>
            {cancel && (
              <button
                type="button"
                onClick={cancel}
                className="min-h-10 text-muted"
              >
                Cancel
              </button>
            )}
          </div>
        </fieldset>
      </form>
      <aside className="min-w-0">
        <div className="overflow-hidden rounded-2xl border border-gold/30 bg-canvas">
          <h3 className="border-b border-white/10 bg-surface px-5 py-4 font-semibold">
            Promotion preview
          </h3>
          <div className="p-4 sm:p-5">
            {!invalidAmount && endsAt ? (
              <PlanOptions
                plans={plans}
                offers={offers}
                selected={selected}
                onSelect={setSelected}
              />
            ) : (
              <p className="text-sm text-muted">
                Enter a valid discount and end date.
              </p>
            )}
            {!invalidAmount && Object.keys(offers).length === 0 && (
              <p className="mt-3 text-sm text-gold-light">
                The eligible plans are hidden in Pricing.
              </p>
            )}
          </div>
        </div>
        <p className="mt-4 text-sm leading-relaxed text-muted">
          Preview shows this offer on its own. Customers get one discount per
          plan, whichever saves more on the first payment.
        </p>
        <p className="mt-2 text-sm leading-relaxed text-muted">
          {duration === "once"
            ? "After the first payment, members renew at the regular rate."
            : "Members who join during the offer keep the discount on renewals, even after the offer ends."}
        </p>
      </aside>
    </div>
  );
}
