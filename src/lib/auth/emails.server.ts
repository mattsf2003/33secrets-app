import { sendEmail, type Email } from "../email.server.ts";

export const verificationExpiresIn = 60 * 60;
export const resetPasswordTokenExpiresIn = 30 * 60;

type Account = { user: { email: string } };
type LinkEmail = Account & { url: string };

// Use the exact link Better Auth generated, including the callback and token.
// Do not send credentials to another origin or include bad URLs in errors.
function accountLink(url: string) {
  const base = URL.parse(process.env.BETTER_AUTH_URL ?? "");
  const link = URL.parse(url);
  if (
    !base ||
    !link ||
    link.origin !== base.origin ||
    link.username ||
    link.password ||
    (link.protocol !== "https:" &&
      !(
        link.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(link.hostname)
      ))
  )
    throw new Error("Invalid account email link.");
  return link.href;
}

function template(
  title: string,
  description: string,
  note: string,
  action?: { label: string; url: string },
): Email {
  // Copy is static. The only dynamic content in the HTML is the escaped URL.
  const url = action && accountLink(action.url);
  const href = url
    ?.replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const button = action
    ? `
    <p style="margin:28px 0">
      <a href="${href}" style="display:inline-block;padding:14px 24px;background:#9e0b14;border-radius:24px;color:#fff;font-weight:bold;text-decoration:none">${action.label}</a>
    </p>
    <p style="margin:0 0 24px;font-size:13px;line-height:20px;color:#c8c2b8">If the button doesn’t work, copy this link into your browser.<br>
      <a href="${href}" style="color:#f2d27a;word-break:break-all;overflow-wrap:anywhere">${href}</a>
    </p>`
    : "";

  return {
    subject: `${title} | 33 Secrets`,
    text: [
      "33 SECRETS",
      title,
      description,
      action && `${action.label}: ${url}`,
      note,
    ]
      .filter(Boolean)
      .join("\n\n"),
    html: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#080809">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#080809">
<tr><td align="center" style="padding:32px 12px">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:540px;table-layout:fixed;background:#141418;border-radius:16px;font:16px/25px Arial,sans-serif;color:#fff">
    <tr><td style="padding:22px 26px;border-bottom:1px solid #8f6b22;font-size:20px;font-weight:900;letter-spacing:1px"><span style="color:#f2d27a">33</span> SECRETS</td></tr>
    <tr><td style="padding:28px 26px">
      <h1 style="margin:0 0 14px;font-size:26px;line-height:32px">${title}</h1>
      <p style="margin:0 0 24px">${description}</p>${button}
      <p style="margin:0;padding-top:18px;border-top:1px solid #38383c;color:#c8c2b8;font-size:14px;line-height:21px">${note}</p>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>`,
  };
}

// These match Better Auth's verification, reset and post-reset callbacks.
export function sendVerificationEmail({ user, url }: LinkEmail) {
  return sendEmail(
    user.email,
    template(
      "Verify your email address",
      `Confirm your email to finish setting up your 33 Secrets account. This link expires in ${verificationExpiresIn / 60} minutes.`,
      "If you didn’t create an account, you can ignore this email.",
      { label: "Verify email address", url },
    ),
  );
}

export function sendResetPassword({ user, url }: LinkEmail) {
  return sendEmail(
    user.email,
    template(
      "Reset your password",
      `Choose a new password for your 33 Secrets account. This link expires in ${resetPasswordTokenExpiresIn / 60} minutes.`,
      "If you didn’t request a reset, you can ignore this email. Your password will stay the same.",
      { label: "Reset password", url },
    ),
  );
}

export async function onPasswordReset({ user }: Account) {
  // The password has already changed. A notification failure must not make
  // Better Auth report a failed reset to the user.
  try {
    await sendEmail(
      user.email,
      template(
        "Your password has been changed",
        "You can now sign in to 33 Secrets with your new password.",
        "If you didn’t make this change, open 33 Secrets and use Forgot password? on the sign-in page immediately. Secure your email account as well.",
      ),
    );
  } catch {
    console.error("Could not send the password change notification.");
  }
}
