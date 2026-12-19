import { MailCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { authClient } from "@/lib/auth/client";
import { requestSessionCheck } from "@/lib/auth/session-refresh";
import type { AppUser } from "@/lib/auth/use-current-user";
import {
  accountDestination,
  verificationCallback,
} from "@/lib/auth/verification";

const unavailable =
  "We couldn’t send the email. Check the address and try again later.";

export function VerifyEmail({
  user,
  search,
}: {
  user: AppUser;
  search: URLSearchParams;
}) {
  const initial = search.get("verification");
  const [sent, setSent] = useState(initial === "sent");
  const [seconds, setSeconds] = useState(sent ? 30 : 0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(
    initial === "failed"
      ? unavailable
      : initial === "complete"
        ? search.has("error")
          ? "This link has expired or is invalid. Request a new email below."
          : "This account still needs verification. Check the address below."
        : "",
  );
  const destination = accountDestination(search, user.role === "admin");

  useEffect(() => {
    if (!seconds) return;
    const timer = window.setTimeout(() => setSeconds(seconds - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [seconds]);

  // Verification often happens in a different tab or on a phone. The original
  // tab retains the promo code and checkout draft in sessionStorage.
  async function check() {
    setBusy(true);
    try {
      const { data, error } = await authClient.getSession({
        query: { disableCookieCache: true },
      });
      if (error?.status === 401 || (!error && !data?.user)) {
        requestSessionCheck();
        setError("Sign in again to verify your email.");
        return;
      }
      if (error || !data) throw new Error();
      if (data.user.id !== user.id) return window.location.reload();
      if (data.user.emailVerified) return window.location.replace(destination);
      setError(
        "Your email is still unverified. Open the link in your inbox, then try again.",
      );
    } catch {
      setError("Couldn’t check your account. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    if (busy || seconds || !user.primaryEmail) return;
    setBusy(true);
    setError("");
    try {
      const result = await authClient.sendVerificationEmail({
        email: user.primaryEmail,
        callbackURL: verificationCallback(search),
      });
      if (result.error) {
        if (result.error.status === 401) {
          requestSessionCheck();
          setError("Sign in again to verify your email.");
          return;
        }
        if (result.error.code === "EMAIL_ALREADY_VERIFIED")
          return window.location.reload();
        if (result.error.status === 429) {
          setSeconds(60);
          setError("Too many requests. Wait a minute before trying again.");
        } else setError(unavailable);
        return;
      }
      setSent(true);
      setSeconds(30);
    } catch {
      setError(unavailable);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="verify-heading" className="text-center">
      <MailCheck aria-hidden className="mx-auto mb-4 size-9 text-gold-light" />
      <h1 id="verify-heading" className="text-2xl font-semibold">
        {sent ? "Check your inbox" : "Verify your email"}
      </h1>
      <p className="mt-3 text-sm leading-6 text-muted" role="status">
        {sent
          ? "We sent a verification link to"
          : "Confirm your address to continue with your account."}
        <strong className="block break-all text-white">
          {user.primaryEmail}
        </strong>
      </p>
      <p className="mt-3 text-sm leading-6 text-muted">
        {sent
          ? "The link expires in one hour. Check your spam folder if it hasn’t arrived."
          : "You can keep chatting while you verify. Checkout, billing and administration require a verified address."}
      </p>
      {error && (
        <p role="alert" className="mt-4 text-sm text-red-300">
          {error}
        </p>
      )}
      <div className="mt-6 flex flex-col gap-1 border-b border-white/10 pb-3">
        <button
          type="button"
          disabled={busy || seconds > 0}
          onClick={send}
          className={
            (sent ? "order-2 text-gold-light" : "btn-crimson") +
            " min-h-12 rounded-full text-sm font-semibold disabled:opacity-60"
          }
        >
          {sent ? "Resend verification email" : "Send verification email"}
          {seconds > 0 && " (" + seconds + "s)"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={check}
          className={
            (sent ? "btn-crimson" : "text-gold-light") +
            " min-h-12 rounded-full text-sm font-semibold disabled:opacity-60"
          }
        >
          I’ve verified my email
        </button>
      </div>
    </section>
  );
}
