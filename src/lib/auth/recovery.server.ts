import { createHash } from "node:crypto";
import { getCurrentAuthContext } from "@better-auth/core/context";
import { waitUntil } from "@vercel/functions";
import { emailAndPasswordEnabled } from "./email-password.ts";
import {
  onPasswordReset,
  resetPasswordTokenExpiresIn,
  sendResetPassword,
} from "./emails.server.ts";

const resetPrefix = "password-recovery-sha256:";

export const recoveryOptions = {
  verification: {
    storeIdentifier: {
      default: "plain" as const,
      overrides: {
        "reset-password:": {
          // Keep a separate namespace so a stored digest cannot itself be
          // submitted as a token through Better Auth's legacy plaintext lookup.
          hash: async (identifier: string) =>
            resetPrefix + createHash("sha256").update(identifier).digest("hex"),
        },
      },
    },
  },
  emailAndPassword: {
    enabled: emailAndPasswordEnabled,
    resetPasswordTokenExpiresIn,
    revokeSessionsOnPasswordReset: true,
    async sendResetPassword(data: Parameters<typeof sendResetPassword>[0]) {
      // Keep provider latency and failures out of the public account lookup.
      waitUntil(
        sendResetPassword(data).catch(() => {
          console.error("Could not send password recovery email.");
        }),
      );
    },
    async onPasswordReset(data: { user: { id: string; email: string } }) {
      // Better Auth consumes the submitted token. Invalidate any other outstanding
      // links for this user too, without touching another verification flow.
      try {
        const { context } = await getCurrentAuthContext();
        await context.adapter.deleteMany({
          model: "verification",
          where: [
            { field: "value", value: data.user.id },
            {
              field: "identifier",
              operator: "starts_with",
              value: resetPrefix,
            },
          ],
        });
      } catch {
        // This callback runs before session revocation in Better Auth 1.6.33.
        console.error("Could not clear outstanding password recovery links.");
      }
      waitUntil(onPasswordReset(data));
    },
  },
};

// Better Auth validates the emailed token before redirecting. Move it into
// the fragment so the reset page request and its access logs never receive it.
export function resetRedirect(response: Response) {
  const location = response.headers.get("location");
  if (!location) return response;
  const target = new URL(location);
  const token = target.searchParams.get("token");
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set(
    "Location",
    token
      ? "/reset-password#token=" + encodeURIComponent(token)
      : "/reset-password?error=INVALID_TOKEN",
  );
  return new Response(null, { status: response.status, headers });
}
