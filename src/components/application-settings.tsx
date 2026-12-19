import { protectedFetch } from "@/lib/auth/session-refresh";
import { Check, Minus, Plus, RotateCcw } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import {
  isFreeResponseCap,
  MAX_FREE_RESPONSE_CAP,
  trialLabel,
} from "@/lib/free-responses";
import type { AppSettings } from "@/lib/settings.server";

const endpoint = "/api/admin/settings";

export function ApplicationSettings() {
  const [settings, setSettings] = useState<AppSettings>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);

  function showSettings(current: AppSettings) {
    setSettings(current);
    setDraft(String(current.freeResponseCap));
    setError("");
    setConflict(false);
  }

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await protectedFetch(endpoint, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        showSettings(await response.json());
      } catch {
        if (!controller.signal.aborted)
          setError("Couldn’t load settings. Check your access and try again.");
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  const value = /^\d+$/.test(draft) ? Number(draft) : NaN;
  const valid = isFreeResponseCap(value);
  const changed = value !== settings?.freeResponseCap;

  function edit(next: string) {
    setDraft(next);
    setSaved(false);
    if (!conflict) setError("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || !changed || !valid || saving || conflict) return;
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      const response = await protectedFetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          freeResponseCap: value,
          revision: settings.revision,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        setConflict(response.status === 409);
        setError(result.error ?? "Failed to save the limit. Please try again.");
        return;
      }
      showSettings(result);
      setSaved(true);
    } catch {
      setError(
        "Couldn’t confirm the change. Reload to check the current limit.",
      );
    } finally {
      setSaving(false);
    }
  }

  if (!settings)
    return error ? (
      <p role="alert" className="text-sm text-red-300">
        {error}{" "}
        <a href="/admin" className="underline">
          Reload settings
        </a>
      </p>
    ) : (
      <p role="status" className="text-sm text-muted">
        Loading settings…
      </p>
    );

  return (
    <section
      aria-label="Application settings"
      className="grid items-start gap-6 md:grid-cols-[1.45fr_1fr]"
    >
      <form
        onSubmit={save}
        className="min-w-0 rounded-2xl border border-white/15 bg-surface"
      >
        <div className="p-5 sm:p-7">
          <h2 className="text-xl font-semibold">Free trial</h2>
          <p className="mt-2 max-w-md text-sm leading-relaxed text-muted">
            Choose how many free replies guests and customers get before the
            advisor asks them to subscribe.
          </p>
          <label
            htmlFor="trial-cap"
            className="mt-7 block text-sm font-semibold"
          >
            Free response limit
          </label>
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <div className="flex h-12 overflow-hidden rounded-xl border border-white/25 bg-canvas focus-within:border-gold">
              <button
                type="button"
                aria-label="Decrease limit"
                disabled={saving || !valid || value === 0}
                onClick={() => edit(String(value - 1))}
                className="grid w-12 place-items-center text-gold-light hover:bg-raised focus-visible:-outline-offset-2 disabled:opacity-40"
              >
                <Minus className="size-4" />
              </button>
              <input
                id="trial-cap"
                inputMode="numeric"
                required
                value={draft}
                disabled={saving}
                aria-invalid={!valid}
                aria-describedby="trial-help"
                className="w-28 border-x border-white/15 bg-transparent text-center text-lg font-semibold tabular-nums focus-visible:-outline-offset-2"
                onChange={(e) => edit(e.target.value)}
              />
              <button
                type="button"
                aria-label="Increase limit"
                disabled={saving || !valid || value === MAX_FREE_RESPONSE_CAP}
                onClick={() => edit(String(value + 1))}
                className="grid w-12 place-items-center text-gold-light hover:bg-raised focus-visible:-outline-offset-2 disabled:opacity-40"
              >
                <Plus className="size-4" />
              </button>
            </div>
            {changed && (
              <span className="text-sm text-muted">
                Current limit · {settings.freeResponseCap}
              </span>
            )}
          </div>
          <div id="trial-help" className="mt-3 text-sm leading-relaxed">
            {!valid && (
              <p role="alert" className="text-red-300">
                Enter a whole number from 0 to{" "}
                {MAX_FREE_RESPONSE_CAP.toLocaleString()}.
              </p>
            )}
            <p className="text-muted">
              Set to 0 to require a subscription from the first prompt. Changing
              the limit keeps existing usage counts.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-white/10 px-5 py-4 sm:px-7">
          <button
            type="submit"
            disabled={!valid || !changed || saving || conflict}
            className="btn-crimson min-h-11 rounded-full px-5 text-xs hover:brightness-110 disabled:opacity-55"
          >
            {saving ? "Saving…" : "Save changes"}
          </button>
          {changed && !conflict && (
            <button
              type="button"
              disabled={saving}
              className="flex min-h-11 items-center gap-2 text-sm text-muted hover:text-white"
              onClick={() => edit(String(settings.freeResponseCap))}
            >
              <RotateCcw className="size-3.5" />
              Discard
            </button>
          )}
          {saved && (
            <span
              role="status"
              className="flex items-center gap-1.5 text-sm text-gold-light"
            >
              <Check className="size-4" />
              Changes saved
            </span>
          )}
          {error && (
            <p className="w-full text-sm text-red-300" role="alert">
              {error}{" "}
              <a href="/admin" className="underline">
                Reload settings
              </a>
            </p>
          )}
        </div>
      </form>
      <aside className="min-w-0">
        <div className="overflow-hidden rounded-2xl border border-gold/30 bg-canvas">
          <div className="flex items-center justify-between gap-2 border-b border-white/10 bg-surface px-5 py-4">
            <h2 className="font-semibold">Advisor preview</h2>
            <span className="text-xs text-muted">New visitor</span>
          </div>
          <div className="flex min-h-48 flex-col items-center justify-center gap-4 px-3 py-6">
            <img
              src="/emblem-gloss.jpg"
              alt=""
              className="size-24 object-contain"
            />
            <p
              className="text-center text-sm text-gold-light tabular-nums"
              aria-live="polite"
            >
              {!valid ? "Enter a valid limit" : trialLabel(value, value)}
            </p>
          </div>
        </div>
        <p className="mt-4 break-words text-sm leading-relaxed text-muted">
          {settings.updatedAt ? (
            <>
              Last saved{" "}
              {new Date(settings.updatedAt).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              })}
              {settings.updatedBy && <> by {settings.updatedBy}</>}.
            </>
          ) : (
            "The default limit is active."
          )}{" "}
          The advisor checks for changes every minute and when visitors return
          to the tab.
        </p>
      </aside>
    </section>
  );
}
