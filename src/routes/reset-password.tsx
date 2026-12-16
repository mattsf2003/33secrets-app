import { createFileRoute } from "@tanstack/react-router";
import { Eye, EyeOff } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  RecoveryPage,
  recoveryInput,
  recoveryButton,
} from "@/components/recovery-page";
import { authClient } from "@/lib/auth/client";

export const Route = createFileRoute("/reset-password")({
  component: ResetPassword,
  headers: () => ({
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  }),
  head: () => ({
    meta: [
      { title: "Reset password | 33 SECRETS" },
      { name: "referrer", content: "no-referrer" },
      { name: "robots", content: "noindex" },
    ],
  }),
});

function ResetPassword() {
  const [step, setStep] = useState<"loading" | "reset" | "invalid" | "success">(
    "loading",
  );
  const token = useRef("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (token.current) return;
    const url = new URL(window.location.href);
    const value = new URLSearchParams(url.hash.slice(1)).get("token");
    window.history.replaceState(window.history.state, "", url.pathname);
    if (url.searchParams.has("error") || !value) return setStep("invalid");
    token.current = value;
    setStep("reset");
  }, []);

  async function reset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !token.current) return;
    const fields = new FormData(event.currentTarget);
    const newPassword = String(fields.get("password"));
    if (newPassword !== fields.get("confirm"))
      return setError("The passwords don’t match. Enter them again.");
    setBusy(true);
    setError("");
    try {
      const result = await authClient.resetPassword({
        newPassword,
        token: token.current,
      });
      if (result.error?.code === "INVALID_TOKEN") {
        token.current = "";
        return setStep("invalid");
      }
      if (result.error?.status === 429)
        return setError("Too many attempts. Wait a minute and try again.");
      if (result.error) throw new Error();
      token.current = "";
      setStep("success");
    } catch {
      setError(
        "Couldn’t confirm the password change. Try signing in or request a new link.",
      );
    } finally {
      setBusy(false);
    }
  }

  if (step === "loading")
    return (
      <p role="status" className="p-6 text-muted">
        Checking your link…
      </p>
    );
  if (step === "invalid")
    return (
      <RecoveryPage
        state="invalid"
        title="This link is no longer valid"
        description="The link may have expired or already been used. Request another link to reset your password."
      >
        <a className={recoveryButton} href="/forgot-password">
          Request a new link
        </a>
      </RecoveryPage>
    );
  if (step === "success")
    return (
      <RecoveryPage
        state="success"
        title="Password updated"
        description="You’ve been signed out on all devices. Sign in again with your new password."
      >
        <a className={recoveryButton} href="/login">
          Sign in
        </a>
      </RecoveryPage>
    );
  return (
    <RecoveryPage
      title="Choose a new password"
      description="Use at least 8 characters. Changing your password will sign you out on all devices."
    >
      <form method="post" onSubmit={reset} className="space-y-5">
        <div className="relative">
          <label htmlFor="password" className="block text-sm text-muted">
            New password
          </label>
          <input
            id="password"
            name="password"
            autoComplete="new-password"
            className={recoveryInput + " pr-12"}
            type={visible ? "text" : "password"}
            minLength={8}
            maxLength={128}
            required
          />
          <button
            type="button"
            onClick={() => setVisible(!visible)}
            aria-label={visible ? "Hide passwords" : "Show passwords"}
            className="absolute right-0 bottom-0 grid size-12 place-items-center text-muted hover:text-white"
          >
            {visible ? (
              <EyeOff className="size-5" />
            ) : (
              <Eye className="size-5" />
            )}
          </button>
        </div>
        <label className="block text-sm text-muted">
          Confirm new password
          <input
            name="confirm"
            autoComplete="new-password"
            className={recoveryInput}
            type={visible ? "text" : "password"}
            minLength={8}
            maxLength={128}
            required
          />
        </label>
        {error && (
          <p className="text-sm text-red-300" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className={recoveryButton} disabled={busy}>
          {busy ? "Updating password…" : "Update password"}
        </button>
      </form>
    </RecoveryPage>
  );
}
