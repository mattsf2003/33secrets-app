import { useEffect, useRef, type ReactNode } from "react";
import { toast, Toaster } from "sonner";
import {
  authClient,
  authEnabled,
  isSigningOut,
  rememberSessionExpiry,
  sessionNoticeKey,
} from "./client";
import { watchGuestSignIn, watchSession } from "./session-refresh";

function showNotice() {
  toast("Your session has expired. Sign in again to access your account.", {
    id: sessionNoticeKey,
    duration: 7000,
  });
}

function SessionMonitor() {
  const { data, isPending, error, refetch } = authClient.useSession();
  const signedIn = Boolean(data?.user);
  const wasSignedIn = useRef(false);

  useEffect(() => {
    if (isPending) return;
    if (signedIn) return watchSession(refetch);
    return watchGuestSignIn(async () => {
      const { data } = await authClient.getSession({
        query: { disableCookieCache: true },
      });
      return Boolean(data?.user);
    }, refetch);
  }, [signedIn, isPending, refetch]);

  useEffect(() => {
    if (isPending || (error && error.status !== 401)) return;
    const expired = wasSignedIn.current && !signedIn;
    wasSignedIn.current = signedIn;
    if (!expired || isSigningOut()) return;
    const path = window.location.pathname;
    if (path === "/admin") {
      rememberSessionExpiry();
      window.location.replace("/login?from=admin");
    } else if (path === "/login" || path === "/checkout") {
      showNotice();
    }
  }, [signedIn, isPending, error]);

  useEffect(() => {
    try {
      if (sessionStorage.getItem(sessionNoticeKey)) {
        sessionStorage.removeItem(sessionNoticeKey);
        showNotice();
      }
    } catch {
      // No storage available.
    }
  }, []);

  return null;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  return (
    <>
      <Toaster theme="dark" position="top-center" />
      {authEnabled && <SessionMonitor />}
      {children}
    </>
  );
}
