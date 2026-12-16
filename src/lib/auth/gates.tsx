import { useState, type ReactNode } from "react";
import { Navigate } from "@tanstack/react-router";
import { LogIn, LogOut, ShieldCheck } from "lucide-react";
import { hasPermission } from "./permissions";
import { toast } from "sonner";
import { authEnabled, signOut } from "./client";
import { resolveSignInGateState } from "./sign-in-gate";
import { useCurrentUserState } from "./use-current-user";

export const SIGN_IN_PATH = "/login";

export function SignedIn({ children }: { children: ReactNode }) {
  const { user } = useCurrentUserState();
  return user ? <>{children}</> : null;
}

/**
 * Render children only once we KNOW the visitor is signed out (`isPending` has
 * cleared and there is no user). Hidden while the session is still loading.
 */
export function SignedOut({ children }: { children: ReactNode }) {
  const { user, isPending } = useCurrentUserState();
  if (isPending || user) return null;
  return <>{children}</>;
}

/**
 * Client-side redirect to the sign-in route (TanStack `<Navigate>` — NOT a full
 * `window.location` reload). A hard navigation re-bootstraps the SPA and re-runs
 * session loading, which feels like a second "Loading…" on /login.
 *
 * Guard routes by waiting out `isPending` first (see `use-current-user`), then
 * render this.
 */
export function RedirectToSignIn({ to = SIGN_IN_PATH }: { to?: string }) {
  return <Navigate to={to} />;
}

export function SignInGate({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback?: ReactNode;
}) {
  const { user, isPending } = useCurrentUserState();
  const state = resolveSignInGateState({ isPending, hasUser: user !== null });
  if (state === "pending") return null;
  if (state === "signed_in") return <>{children}</>;
  return <>{fallback ?? <SignInButtons />}</>;
}

export function SignInButtons() {
  if (!authEnabled) return null;
  return (
    <a
      href={SIGN_IN_PATH}
      className="flex min-h-11 items-center gap-3 text-sm font-semibold text-gold-light hover:text-white"
    >
      <LogIn className="size-4" aria-hidden="true" /> Sign in or create account
    </a>
  );
}

export function UserButton({
  accountPage = false,
}: { accountPage?: boolean } = {}) {
  const [signingOut, setSigningOut] = useState(false);
  const { user, isPending } = useCurrentUserState();
  if (isPending) return null;
  if (!user) return <SignInButtons />;
  return (
    <>
      {!user.emailVerified && !accountPage ? (
        <a
          href="/login"
          className="flex min-h-11 items-center gap-2 text-sm font-semibold text-gold-light hover:text-white"
        >
          <ShieldCheck className="size-4" aria-hidden="true" /> Verify email
        </a>
      ) : (
        user.emailVerified &&
        hasPermission(user.role, "administrators:read") && (
          <a
            href="/admin"
            className="flex min-h-11 items-center gap-2 text-sm font-semibold text-gold-light hover:text-white"
          >
            <ShieldCheck className="size-4" aria-hidden="true" /> Administration
          </a>
        )
      )}
      <div className="flex items-center justify-between gap-3 text-sm">
        <a
          href="/login"
          className="truncate underline-offset-4 hover:underline"
          title="Account details"
        >
          {user.displayName || user.primaryEmail}
        </a>
        <button
          type="button"
          className="flex min-h-11 shrink-0 items-center gap-2 text-gold-light hover:text-white"
          disabled={signingOut}
          onClick={() => {
            setSigningOut(true);
            void signOut().catch(() => {
              setSigningOut(false);
              toast("Could not sign out. Please try again.");
            });
          }}
        >
          <LogOut className="size-4" aria-hidden="true" />{" "}
          {signingOut ? "Signing out…" : "Sign out"}
        </button>
      </div>
    </>
  );
}
