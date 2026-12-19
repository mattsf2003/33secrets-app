import { createFileRoute, useLocation } from "@tanstack/react-router";
import { ArrowLeft, Eye, EyeOff, CheckCircle2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import { authClient, authEnabled } from "@/lib/auth/client";
import { UserButton } from "@/lib/auth/gates";
import { BillingPortal } from "@/components/billing-portal";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import {
  accountDestination,
  verificationCallback,
} from "@/lib/auth/verification";
import { VerifyEmail } from "@/components/verify-email";
import { claimGuestHistory } from "@/lib/history-import";

export const Route = createFileRoute("/login")({
  component: Login,
  head: () => ({
    meta: [
      { title: "Sign in | 33 SECRETS" },
      { name: "referrer", content: "no-referrer" },
    ],
  }),
});

const inputStyle =
  "mt-1.5 h-12 w-full rounded-xl border border-gold/35 bg-surface px-3 text-base text-white focus:border-gold-light";

function Login() {
  const { user, isPending } = useCurrentUserState();
  const search = new URLSearchParams(
    useLocation({ select: (location) => location.searchStr }),
  );
  const returned = search.get("verification") === "complete";
  const destination = accountDestination(search, user?.role === "admin");
  const [register, setRegister] = useState(false);
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    const email = String(fields.get("email")).trim();
    const password = String(fields.get("password"));
    const name = String(fields.get("name") ?? "").trim();
    if (register && !name) return setError("Enter a display name.");
    setBusy(true);
    setError("");
    try {
      let deliveryFailed = false;
      const result = register
        ? await authClient.signUp.email(
            {
              name,
              email,
              password,
              callbackURL: verificationCallback(search),
            },
            {
              onResponse({ response }) {
                deliveryFailed =
                  response.headers.get("x-verification-delivery") === "failed";
              },
            },
          )
        : await authClient.signIn.email({ email, password });
      if (result.error) {
        if (result.error.status === 429)
          setError("Too many attempts. Please wait a minute and try again.");
        else if (result.error.status >= 500)
          setError("Sign-in is temporarily unavailable. Try again later.");
        else if (register)
          setError(
            "Could not create your account. Check your details or sign in if you already have an account.",
          );
        else setError("Check your email and password and try again.");
        setBusy(false);
        return;
      }
      if (register && result.data?.token && fields.has("transferHistory")) {
        try {
          await claimGuestHistory(result.data.user.id);
        } catch {
          setError("Your account was created. We couldn’t finish transferring your guest history. Keep this browser’s data and return to the advisor to retry.");
          setBusy(false);
          return;
        }
      }
      if (!result.data?.user.emailVerified) {
        search.delete("error");
        search.set(
          "verification",
          register ? (deliveryFailed ? "failed" : "sent") : "pending",
        );
        window.location.replace("/login?" + search);
        return;
      }
      window.location.replace(
        accountDestination(search, result.data.user.role === "admin"),
      );
    } catch {
      setError("Could not connect. Check your connection and try again.");
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-dvh flex-col bg-canvas px-6 py-5 text-fg">
      <a
        href="/"
        className="inline-flex min-h-11 items-center gap-2 self-start text-sm text-muted hover:text-white"
      >
        <ArrowLeft className="size-4" /> Back to advisor
      </a>
      <div className="mx-auto my-auto w-full max-w-sm py-6">
        <div className="mb-9 flex items-center justify-center gap-3">
          <img
            src="/emblem-gloss.jpg"
            alt=""
            className="size-16 object-contain"
          />
          <span className="impact-title text-4xl">33 Secrets</span>
        </div>
        {!authEnabled ? (
          <p>Sign-in is unavailable.</p>
        ) : isPending ? (
          <p role="status">Checking your session…</p>
        ) : user && !busy ? (
          <>
            {error && <p role="alert" className="mb-3 text-sm text-red-300">{error}</p>}
            {!user.emailVerified ? (
              <VerifyEmail key={user.id} user={user} search={search} />
            ) : (
              <>
                <h1 className="mb-3 flex items-center gap-2 text-2xl font-semibold">
                  {returned && <CheckCircle2 className="text-gold-light" />}
                  {returned ? "Email verified" : "Your account"}
                </h1>
                {(returned || destination !== "/") && (
                  <div className="mb-6">
                    {destination.startsWith("/#plans-") && (
                      <p className="mb-4 text-sm text-muted">
                        If you applied a promo code, return to your original tab
                        to keep it.
                      </p>
                    )}
                    <a
                      href={destination}
                      className="btn-crimson flex min-h-12 items-center justify-center rounded-full text-sm font-semibold"
                    >
                      {destination === "/admin"
                        ? "Continue to administration"
                        : destination === "/"
                          ? "Return to advisor"
                          : destination.startsWith("/checkout")
                            ? "Resume checkout"
                            : "Review " + search.get("plan") + " plan"}
                    </a>
                  </div>
                )}
              </>
            )}
            <details open={user.emailVerified} className="mb-2">
              <summary className="cursor-pointer py-3 text-sm text-muted">
                Account details
              </summary>
              <dl className="space-y-3 rounded-xl border border-gold/30 bg-surface p-4 text-sm">
                <div>
                  <dt className="text-muted">Email</dt>
                  <dd className="break-all">{user.primaryEmail}</dd>
                </div>
                <div>
                  <dt className="text-muted">Account ID</dt>
                  <dd className="select-all break-all font-mono">{user.id}</dd>
                </div>
                <div>
                  <dt className="text-muted">Role</dt>
                  <dd>
                    {user.role === "admin" ? "Administrator" : "Customer"}
                  </dd>
                </div>
              </dl>
            </details>
            {user.emailVerified && <BillingPortal key={user.id} />}
            <UserButton accountPage />
          </>
        ) : (
          <form method="post" onSubmit={submit} className="space-y-5">
            {returned && (
              <p
                role="status"
                className="rounded-xl border border-gold/30 bg-surface p-4 text-sm"
              >
                {search.has("error")
                  ? "This link has expired or is invalid. Sign in to request another email."
                  : "Sign in to continue, or return to the tab where you requested verification."}
              </p>
            )}
            <h1 className="text-center text-2xl font-semibold">
              {register ? "Create your account" : "Sign in"}
            </h1>
            {register && (
              <label className="block text-sm text-muted">
                Display name
                <input
                  className={inputStyle}
                  name="name"
                  autoComplete="name"
                  maxLength={80}
                  required
                />
              </label>
            )}
            <label className="block text-sm text-muted">
              Email
              <input
                className={inputStyle}
                name="email"
                type="email"
                autoComplete="email"
                required
              />
            </label>
            <div className="relative">
              <label htmlFor="password" className="block text-sm text-muted">
                Password
              </label>
              <input
                className={inputStyle + " pr-12"}
                name="password"
                id="password"
                type={visible ? "text" : "password"}
                autoComplete={register ? "new-password" : "current-password"}
                required
                minLength={8}
                maxLength={128}
              />
              <button
                type="button"
                className="absolute right-0 bottom-0 grid size-12 place-items-center text-muted"
                aria-label={visible ? "Hide password" : "Show password"}
                onClick={() => setVisible(!visible)}
              >
                {visible ? (
                  <EyeOff className="size-5" />
                ) : (
                  <Eye className="size-5" />
                )}
              </button>
            </div>
            {!register && (
              <div className="-mt-3 text-right">
                <a
                  href="/forgot-password"
                  className="inline-flex min-h-11 items-center text-sm font-semibold text-gold-light hover:underline"
                >
                  Forgot password?
                </a>
              </div>
            )}
            {register && (
              <p className="-mt-3 text-xs text-muted">
                Use at least 8 characters.
              </p>
            )}
            {register && (
              <label className="flex items-start gap-3 text-sm text-muted">
                <input type="checkbox" name="transferHistory" defaultChecked className="mt-1 size-4 shrink-0 accent-gold" />
                Move guest chats, attachments and saved facts from this browser to my new account. Uncheck on a shared device if they aren’t yours.
              </label>
            )}
            {error && (
              <p role="alert" className="text-sm text-red-300">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={busy}
              className="btn-crimson h-12 w-full rounded-full text-sm disabled:opacity-60"
            >
              {busy ? "Please wait…" : register ? "Create account" : "Sign in"}
            </button>
            <p className="text-center text-sm text-muted">
              {register ? "Already have an account?" : "New to 33 Secrets?"}{" "}
              <button
                type="button"
                className="min-h-11 font-semibold text-gold-light hover:underline"
                disabled={busy}
                onClick={() => {
                  setRegister(!register);
                  setVisible(false);
                  setError("");
                }}
              >
                {register ? "Sign in" : "Create account"}
              </button>
            </p>
          </form>
        )}
      </div>
    </main>
  );
}
