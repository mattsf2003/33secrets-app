import { betterAuth } from "better-auth";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { getPglite } from "../db";
import { getPostgresPool } from "../postgres.server.mjs";
import { emailAndPasswordEnabled } from "./email-password";
import { roleField } from "./permissions";
import { pgliteDialect } from "./pglite-dialect";

const databaseUrl = process.env.DATABASE_URL?.trim();
const secret = process.env.BETTER_AUTH_SECRET?.trim();
const baseURL = process.env.BETTER_AUTH_URL?.trim();
const localOrigins = [
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "http://[::1]:8080",
  // The local production preview listens on loopback with a separate port.
  "http://127.0.0.1:8081",
  "http://localhost:8081",
];

// Keep guest chat available even when an environment hasn't provisioned auth yet.
// Never create an ephemeral signing secret or use a shared development identity.
function configureAuth() {
  if (process.env.VITE_AUTH_ENABLED === "false") return null;
  if (!secret || secret.length < 32 || !baseURL) return null;
  const local = localOrigins.includes(baseURL.replace(/\/$/, ""));
  if (local && process.env.VERCEL) return null;
  if (
    !local &&
    (!databaseUrl || !URL.canParse(baseURL) || !baseURL.startsWith("https://"))
  )
    return null;

  return betterAuth({
    appName: "33 Secrets",
    baseURL,
    secret,
    database: databaseUrl
      ? getPostgresPool(databaseUrl)
      : {
          dialect: pgliteDialect(() => getPglite()),
          type: "postgres" as const,
        },
    trustedOrigins: local ? localOrigins : [new URL(baseURL).origin],
    emailAndPassword: { enabled: emailAndPasswordEnabled },
    user: { additionalFields: { role: roleField } },
    account: { accountLinking: { enabled: false } },
    advanced: {
      cookiePrefix: "33secrets",
      useSecureCookies: !local,
      defaultCookieAttributes: { httpOnly: true, sameSite: "lax", path: "/" },
    },
    plugins: [tanstackStartCookies()],
  });
}

export const auth = configureAuth();
export const authConfigured = auth !== null;
