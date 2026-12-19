import { createAuthClient } from "better-auth/react";
import { inferAdditionalFields } from "better-auth/client/plugins";
import type { auth } from "./server";
import { clearAccountDrafts } from "../history-import";

export const authEnabled = import.meta.env.VITE_AUTH_ENABLED !== "false";
export const authClient = createAuthClient({
  // SessionMonitor combines focus, tab visibility and back/forward restores.
  sessionOptions: { refetchOnWindowFocus: false },
  plugins: [inferAdditionalFields<NonNullable<typeof auth>>()],
});

let signingOut = false;
export function isSigningOut() {
  return signingOut;
}

export async function signOut() {
  signingOut = true;
  try {
    const result = await authClient.signOut();
    if (result.error) throw new Error("Sign-out failed");
    try { clearAccountDrafts(); } catch { /* Session storage may be blocked. */ }
    window.location.replace("/");
  } catch (error) {
    signingOut = false;
    throw error;
  }
}

export const sessionNoticeKey = "33secrets:session-expired";

// Home already reloads to isolate each user's advisor history. Carry only
// the notice across that reload, never the account or conversation.
export function rememberSessionExpiry() {
  if (isSigningOut()) return;
  try {
    sessionStorage.setItem(sessionNoticeKey, "1");
  } catch {
    // Storage may be unavailable. The identity change must still proceed.
  }
}
