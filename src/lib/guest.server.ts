import { createHash, randomBytes } from "node:crypto";
import { getCookie, setCookie } from "@tanstack/react-start/server";
import { getSql } from "./db";
import { createGuest, trialStatus } from "./trial.server";

const secure =
  Boolean(process.env.VERCEL) ||
  process.env.BETTER_AUTH_URL?.startsWith("https://") === true;
export const guestCookie = secure
  ? "__Host-33secrets-guest"
  : "33secrets-guest";

export function guestHash(token: string | null | undefined) {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return createHash("sha256").update(token).digest("hex");
}

export function currentIdentity(userId?: string) {
  if (userId) return { userId };
  const hash = guestHash(getCookie(guestCookie));
  return hash ? { guestHash: hash } : null;
}

export async function readOrStartTrial(userId?: string) {
  const sql = await getSql();
  const identity = currentIdentity(userId);
  const existing = identity && (await trialStatus(sql, identity));
  if (existing) return existing;
  if (userId) throw new Error("Account unavailable");
  const token = randomBytes(32).toString("base64url");
  const hash = guestHash(token)!;
  await createGuest(sql, hash);
  setCookie(guestCookie, token, {
    path: "/",
    secure,
    httpOnly: true,
    sameSite: "lax",
    maxAge: 365 * 86400,
  });
  return trialStatus(sql, { guestHash: hash });
}
