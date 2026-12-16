import { createFileRoute } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import {
  RecoveryPage,
  recoveryInput,
  recoveryButton,
} from "@/components/recovery-page";
import { authClient } from "@/lib/auth/client";

export const Route = createFileRoute("/forgot-password")({
  component: ForgotPassword,
  head: () => ({
    meta: [
      { title: "Forgot password | 33 SECRETS" },
      { name: "referrer", content: "no-referrer" },
      { name: "robots", content: "noindex" },
    ],
  }),
});

function ForgotPassword() {
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function requestLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const email = String(new FormData(event.currentTarget).get("email")).trim();
    setBusy(true);
    setError("");
    try {
      const result = await authClient.requestPasswordReset({
        email,
        redirectTo: "/reset-password",
      });
      if (result.error?.status === 429)
        return setError(
          "Too many requests. Wait a minute before trying again.",
        );
      if (result.error?.status === 400)
        return setError("Enter a valid email address.");
      if (result.error) throw new Error();
      setSent(true);
    } catch {
      setError("Couldn’t request a reset link. Please try again later.");
    } finally {
      setBusy(false);
    }
  }

  if (sent)
    return (
      <RecoveryPage
        state="inbox"
        title="Check your inbox"
        description="If an account exists for that email, you’ll receive a reset link. It expires in 30 minutes. Check your spam folder if it hasn’t arrived."
      >
        <a className={recoveryButton} href="/login">
          Return to sign in
        </a>
        <button
          type="button"
          className="mt-2 min-h-11 w-full text-sm font-semibold text-gold-light hover:underline"
          onClick={() => setSent(false)}
        >
          Request another link
        </button>
      </RecoveryPage>
    );

  return (
    <RecoveryPage
      title="Forgot your password?"
      description="Enter your account email to request a password reset link."
    >
      <form method="post" onSubmit={requestLink} className="space-y-5">
        <label className="block text-sm text-muted">
          Email
          <input
            className={recoveryInput}
            name="email"
            type="email"
            autoComplete="email"
            required
          />
        </label>
        {error && (
          <p role="alert" className="text-sm text-red-300">
            {error}
          </p>
        )}
        <button type="submit" className={recoveryButton} disabled={busy}>
          {busy ? "Requesting link…" : "Send reset link"}
        </button>
      </form>
    </RecoveryPage>
  );
}
