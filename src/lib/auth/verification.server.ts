import { getCurrentAuthContext } from "@better-auth/core/context";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import {
  sendVerificationEmail,
  verificationExpiresIn,
} from "./emails.server.ts";
import { verificationCallback } from "./verification.ts";

export const verificationOptions = {
  // Allow the existing trial session to continue. Billing and admin endpoints
  // check the current account's verified flag independently.
  emailVerification: {
    sendOnSignUp: true,
    autoSignInAfterVerification: false,
    expiresIn: verificationExpiresIn,
    async sendVerificationEmail(
      data: Parameters<typeof sendVerificationEmail>[0],
    ) {
      try {
        await sendVerificationEmail(data);
      } catch {
        const ctx = await getCurrentAuthContext();
        if (ctx.path === "/sign-up/email") {
          // Better Auth completes registration even when the initial send fails.
          // Let the authenticated client offer a retry without exposing mail data.
          ctx.setHeader?.("x-verification-delivery", "failed");
          return;
        }
        throw new APIError("SERVICE_UNAVAILABLE", {
          message: "Verification email unavailable. Please try again later.",
        });
      }
    },
  },
  rateLimit: {
    enabled: true,
    customRules: {
      "/send-verification-email": { window: 60, max: 3 },
      "/request-password-reset": { window: 60, max: 3 },
      "/reset-password": { window: 60, max: 5 },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      // Accept one local destination for both halves of the reset redirect.
      if (
        ctx.path === "/request-password-reset" ||
        ctx.path.startsWith("/reset-password/")
      ) {
        const destination =
          ctx.path === "/request-password-reset"
            ? ctx.body?.redirectTo
            : ctx.query?.callbackURL;
        if (destination !== "/reset-password")
          throw new APIError("BAD_REQUEST", {
            message: "Invalid reset destination.",
          });
        return;
      }
      if (ctx.path === "/reset-password" && ctx.query?.token)
        throw new APIError("BAD_REQUEST", {
          message: "Submit the token in the request body.",
        });
      const resend = ctx.path === "/send-verification-email";
      if (resend && !(await getSessionFromCtx(ctx)))
        throw new APIError("UNAUTHORIZED", {
          message: "Sign in to request a verification email.",
        });
      if (
        !resend &&
        ctx.path !== "/sign-up/email" &&
        ctx.path !== "/verify-email"
      )
        return;
      const params = ctx.path === "/verify-email" ? ctx.query : ctx.body;
      const callback = params?.callbackURL;
      const safe = verificationCallback(
        new URLSearchParams(callback?.split("?")[1]),
      );
      if (callback && callback !== safe)
        throw new APIError("BAD_REQUEST", {
          message: "Invalid verification destination.",
        });
      if (params) params.callbackURL = safe;
    }),
  },
};
