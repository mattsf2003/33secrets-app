import { createAuthClient } from "better-auth/react";

export const authEnabled = import.meta.env.VITE_AUTH_ENABLED !== "false";
export const authClient = createAuthClient();

export async function signOut() {
  const result = await authClient.signOut();
  if (result.error) throw new Error("Sign-out failed");
  window.location.replace("/");
}
