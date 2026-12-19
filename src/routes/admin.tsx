import { protectedFetch } from "@/lib/auth/session-refresh";
import { createFileRoute } from "@tanstack/react-router";
import {
  ArrowLeft,
  Tags,
  TicketPercent,
  ShieldCheck,
  SlidersHorizontal,
  UserPlus,
  Users,
} from "lucide-react";
import { PromotionSettings } from "@/components/promotion-settings";
import { PricingSettings } from "@/components/pricing-settings";
import { ApplicationSettings } from "@/components/application-settings";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { hasPermission, type Role } from "@/lib/auth/permissions";
import type { Administrator } from "@/lib/auth/roles.server";
import { useCurrentUserState } from "@/lib/auth/use-current-user";

export const Route = createFileRoute("/admin")({
  head: () => ({ meta: [{ title: "Administration | 33 SECRETS" }] }),
  server: {
    handlers: {
      GET: async ({ next }) => {
        const { getSessionUser } = await import("@/lib/auth/verify.server");
        const user = await getSessionUser();
        const headers = { "Cache-Control": "private, no-store" };
        if (!user?.emailVerified)
          return new Response(null, {
            status: 302,
            headers: { ...headers, Location: "/login?from=admin" },
          });
        if (!hasPermission(user.role, "administrators:read")) {
          return new Response("Administrator access required.", {
            status: 403,
            headers,
          });
        }
        return next();
      },
    },
  },
  component: AdminPage,
});

function AdminPage() {
  const { user, isPending } = useCurrentUserState();
  if (isPending)
    return (
      <p className="p-8" role="status">
        Checking your access…
      </p>
    );
  if (!user?.emailVerified || !hasPermission(user.role, "administrators:read")) {
    return (
      <a href="/" className="block p-8">
        Administrator access required. Return to advisor
      </a>
    );
  }
  return <Dashboard key={user.id} currentId={user.id} />;
}

function Dashboard({ currentId }: { currentId: string }) {
  const [section, setSection] = useState<
    "settings" | "pricing" | "promotions" | "access"
  >("settings");
  const sections = [
    { id: "settings", name: "Settings", icon: SlidersHorizontal },
    { id: "pricing", name: "Pricing", icon: Tags },
    { id: "promotions", name: "Promotions", icon: TicketPercent },
    { id: "access", name: "Administrators", icon: Users },
  ] as const;
  return (
    <main className="min-h-dvh bg-[#09090b] text-fg">
      <header className="border-b border-white/10 bg-canvas">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-5 py-3 sm:px-10">
          <div className="flex items-center gap-2">
            <img
              src="/emblem-gloss.jpg"
              alt=""
              className="size-10 object-contain"
            />
            <span className="impact-title text-xl sm:text-2xl">33 Secrets</span>
          </div>
          <a
            className="flex min-h-11 items-center gap-2 text-sm text-muted hover:text-white"
            href="/"
          >
            <ArrowLeft className="size-4" /> Back to advisor
          </a>
        </div>
      </header>
      <div className="mx-auto max-w-5xl px-5 py-8 sm:px-10 sm:py-12">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
          Administration
        </h1>
        <nav
          aria-label="Administration"
          className="mt-5 mb-7 flex flex-wrap gap-x-3 border-b border-white/15 sm:gap-8"
        >
          {sections.map(({ id, name, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-pressed={section === id}
              onClick={() => setSection(id)}
              className="-mb-px flex min-h-12 items-center gap-2 border-b-2 border-transparent text-xs sm:text-sm font-semibold text-muted hover:text-white aria-pressed:border-gold aria-pressed:text-gold-light"
            >
              <Icon className="hidden size-4 sm:block" aria-hidden="true" />
              {name}
            </button>
          ))}
        </nav>
        <div hidden={section !== "settings"}>
          <ApplicationSettings />
        </div>
        {section === "pricing" && <PricingSettings />}
        {section === "promotions" && <PromotionSettings />}
        {section === "access" && <AccessManager currentId={currentId} />}
      </div>
    </main>
  );
}

type RoleChange = Pick<Administrator, "id" | "email"> & { role: Role };

const fieldClass =
  "mt-1.5 block h-12 w-full rounded-xl border border-gold/35 bg-canvas px-3 text-base text-white focus:border-gold-light";

function AccessManager({ currentId }: { currentId: string }) {
  const [admins, setAdmins] = useState<Administrator[]>();
  const [change, setChange] = useState<RoleChange>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const confirmation = useRef<HTMLHeadingElement>(null);
  const feedback = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (error || notice) feedback.current?.focus();
    else if (change) confirmation.current?.focus();
  }, [change, error, notice]);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const res = await protectedFetch("/api/admin/roles", {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!res.ok) throw new Error();
        setAdmins((await res.json()).administrators);
      } catch {
        if (!controller.signal.aborted)
          setError(
            "Could not load administrators. Refresh the page to check your access.",
          );
      }
    }
    void load();
    return () => controller.abort();
  }, []);

  function review(next: RoleChange) {
    setNotice("");
    setError("");
    setChange(next);
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    review({
      email: String(fields.get("email")).trim(),
      id: String(fields.get("id")).trim(),
      role: "admin",
    });
  }

  async function confirm() {
    if (!change || busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await protectedFetch("/api/admin/roles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(change),
      });
      const result = await response.json();
      if (!response.ok) {
        if (response.status === 401 || response.status === 403)
          setAdmins(undefined);
        setError(
          result.error ?? "Could not confirm access. Refresh and try again.",
        );
        return;
      }
      setAdmins(result.administrators);
      setNotice(
        change.role === "admin"
          ? "Administrator access granted. The new administrator can sign in again."
          : "Administrator access removed. The account is now a customer.",
      );
      setChange(undefined);
    } catch {
      setError(
        "Could not confirm the change. Refresh the list before trying again.",
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <p className="max-w-2xl text-sm text-muted">
        Administrators can change application settings and manage access for
        other accounts. Only grant access to people you trust.
      </p>
      {error && (
        <p
          ref={feedback}
          tabIndex={-1}
          role="alert"
          className="mt-5 text-red-300"
        >
          {error}
        </p>
      )}
      {notice && (
        <p
          ref={feedback}
          tabIndex={-1}
          role="status"
          className="mt-5 text-gold-light"
        >
          {notice}
        </p>
      )}
      {!admins && !error && (
        <p className="mt-5" role="status">
          Loading administrators…
        </p>
      )}
      {admins && (
        <div className="mt-8 grid items-start gap-8 md:grid-cols-[1fr_22rem]">
          <section className="min-w-0">
            <h2 className="text-lg font-semibold">Current administrators</h2>
            <ul className="mt-2 divide-y divide-white/15">
              {admins.map((admin) => (
                <li key={admin.id} className="flex items-center gap-3 py-4">
                  <ShieldCheck
                    className="size-5 shrink-0 text-gold-light"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 grow">
                    <p className="break-words font-semibold">{admin.name}</p>
                    <p className="break-all text-sm text-muted">
                      {admin.email}
                    </p>
                  </div>
                  {admin.id === currentId ? (
                    <span className="text-sm text-gold-light">You</span>
                  ) : (
                    <button
                      type="button"
                      className="min-h-11 text-sm text-red-300 hover:underline"
                      disabled={busy}
                      onClick={() =>
                        review({
                          id: admin.id,
                          email: admin.email,
                          role: "customer",
                        })
                      }
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
          <section className="rounded-2xl border border-gold/30 bg-surface p-5">
            {change ? (
              <div className="space-y-4" aria-live="polite">
                <h2
                  ref={confirmation}
                  tabIndex={-1}
                  className="text-lg font-semibold"
                >
                  {change.role === "admin"
                    ? "Grant administrator access?"
                    : "Remove administrator access?"}
                </h2>
                <div>
                  <p className="break-all">{change.email}</p>
                  <p className="break-all font-mono text-xs text-muted">
                    {change.id}
                  </p>
                </div>
                <p className="text-sm text-muted">
                  This signs the account out on all devices. The new role takes
                  effect on the next sign-in.
                </p>
                <button
                  disabled={busy}
                  className="btn-crimson min-h-12 w-full rounded-full text-sm disabled:opacity-60"
                  onClick={confirm}
                >
                  {busy
                    ? "Saving…"
                    : change.role === "admin"
                      ? "Grant access"
                      : "Remove access"}
                </button>
                <button
                  disabled={busy}
                  className="min-h-11 w-full text-sm font-semibold text-muted hover:text-white"
                  onClick={() => {
                    setChange(undefined);
                    setError("");
                  }}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <form onSubmit={add} className="space-y-4">
                <h2 className="flex items-center gap-2 text-lg font-semibold">
                  <UserPlus className="size-5 text-gold-light" /> Add
                  administrator
                </h2>
                <p className="text-sm text-muted">
                  Ask the person to sign in and click their name in the sidebar.
                  Confirm their email and account ID with them directly.
                </p>
                <label className="block text-sm text-muted">
                  Email
                  <input
                    type="email"
                    required
                    name="email"
                    maxLength={254}
                    autoComplete="off"
                    className={fieldClass}
                  />
                </label>
                <label className="block text-sm text-muted">
                  Account ID
                  <input
                    required
                    name="id"
                    maxLength={128}
                    autoComplete="off"
                    className={fieldClass}
                  />
                </label>
                <button
                  type="submit"
                  className="btn-crimson min-h-12 w-full rounded-full text-sm"
                >
                  Review access
                </button>
              </form>
            )}
          </section>
        </div>
      )}
    </>
  );
}
