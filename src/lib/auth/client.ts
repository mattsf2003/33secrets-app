import { createAuthClient } from "better-auth/react";
import { inferAdditionalFields } from "better-auth/client/plugins";
import type { auth } from "./server";

export const authEnabled = import.meta.env.VITE_AUTH_ENABLED !== "false";
export const authClient = createAuthClient({
  plugins: [inferAdditionalFields<NonNullable<typeof auth>>()],
});

export async function signOut() {
  const result = await authClient.signOut();
  if (result.error) throw new Error("Sign-out failed");
  window.location.replace("/");
}
