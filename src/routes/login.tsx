import { createFileRoute } from "@tanstack/react-router";
import { ArrowLeft, Eye, EyeOff } from "lucide-react";
import { useState, type FormEvent } from "react";
import { authClient, authEnabled } from "@/lib/auth/client";
import { UserButton } from "@/lib/auth/gates";
import { BillingPortal } from "@/components/billing-portal";
import { useCurrentUserState } from "@/lib/auth/use-current-user";

export const Route = createFileRoute("/login")({
  component: Login,
  head: () => ({ meta: [{ title: "Sign in | 33 SECRETS" }] }),
});

const inputStyle =
  "mt-1.5 h-12 w-full rounded-xl border border-gold/35 bg-surface px-3 text-base text-white focus:border-gold-light";

function Login() {
  const { user, isPending } = useCurrentUserState();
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
      const result = register
        ? await authClient.signUp.email({ name, email, password })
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
      const search = new URLSearchParams(window.location.search);
      if (
        search.get("from") === "admin" &&
        result.data?.user.role === "admin"
      ) {
        window.location.replace("/admin");
        return;
      }
      const checkout = search.get("checkout");
      if (checkout && /^cs_test_[a-zA-Z0-9]+$/.test(checkout)) {
        window.location.replace("/checkout?session_id=" + checkout);
        return;
      }
      const plan = search.get("plan");
      window.location.replace(
        plan === "monthly" || plan === "annual" ? "/#plans-" + plan : "/",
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
            <h1 className="mb-3 text-2xl font-semibold">Your account</h1>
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
                <dd>{user.role === "admin" ? "Administrator" : "Customer"}</dd>
              </div>
            </dl>
            <BillingPortal key={user.id} />
            <UserButton />
          </>
        ) : (
          <form method="post" onSubmit={submit} className="space-y-5">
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
            {register && (
              <p className="-mt-3 text-xs text-muted">
                Use at least 8 characters.
              </p>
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
