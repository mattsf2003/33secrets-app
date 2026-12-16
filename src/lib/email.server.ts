import { z } from "zod";

export type Email = {
  subject: string;
  html: string;
  text: string;
};

// Restrict each authentication message to one mailbox. Never pass a list or
// address supplied in a request header through to Resend.
function validSender(from: string) {
  const named = /^[^<>,\r\n]+<([^<>]+)>$/.exec(from);
  return z.email().safeParse(named?.[1] ?? from).success;
}

export async function sendEmail(to: string, message: Email): Promise<void> {
  // Read at send time so a missing mail setting cannot break guest access.
  const key = process.env.RESEND_API_KEY?.trim();
  const from = process.env.EMAIL_FROM?.trim();
  if (!key || !from || !validSender(from))
    throw new Error("Check RESEND_API_KEY and EMAIL_FROM.");
  if (!z.email().safeParse(to).success || /[\r\n]/.test(message.subject))
    throw new Error("Invalid email recipient or subject.");

  const { subject, html, text } = message;
  // Provider errors can include addresses and request details. Keep the
  // response body, authorization header and account links out of logs.
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from, to: [to], subject, html, text }),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  }).catch(() => {
    throw new Error("Could not reach Resend.");
  });

  if (!response.ok)
    throw new Error(`Resend rejected email (HTTP ${response.status}).`);
  const data = await response.json().catch(() => null);
  if (typeof data?.id !== "string" || !data.id)
    throw new Error("Resend did not confirm email acceptance.");
}
