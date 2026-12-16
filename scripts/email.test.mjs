import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { sendEmail } from "../src/lib/email.server.ts";
import {
  sendResetPassword,
  sendVerificationEmail,
  onPasswordReset,
} from "../src/lib/auth/emails.server.ts";

const user = { email: "customer@example.com", name: "Private name" };
const origin = "https://app.example.com";
const from = "33 Secrets <onboarding@resend.dev>";
const url = origin + "/api/auth/verify-email?token=abc&callbackURL=%2F";
const message = { subject: "Test", text: "Hello", html: "<p>Hello</p>" };

// No real provider credentials or network requests, even with a configured .env.
beforeEach((t) => {
  const env = process.env;
  process.env = {
    ...env,
    RESEND_API_KEY: "re_test",
    EMAIL_FROM: from,
    BETTER_AUTH_URL: origin,
  };
  t.after(() => {
    process.env = env;
  });
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ id: "accepted" }),
  );
});

test("verification and reset emails preserve the action link in both formats", async () => {
  for (const [send, link, title, minutes] of [
    [sendVerificationEmail, url, "Verify your email address", 60],
    [
      sendResetPassword,
      origin + "/api/auth/reset-password/abc?callbackURL=%2Freset",
      "Reset your password",
      30,
    ],
  ]) {
    await send({ user, url: link, token: "unused-token" });
    const [endpoint, options] = fetch.mock.calls.at(-1).arguments;
    assert.equal(endpoint, "https://api.resend.com/emails");
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer re_test");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    const mail = JSON.parse(options.body);
    assert.deepEqual(mail.to, [user.email]);
    assert.equal(mail.from, from);
    assert.equal(mail.subject, title + " | 33 Secrets");
    assert.ok(
      mail.html.includes('href="' + link.replaceAll("&", "&amp;") + '"'),
    );
    assert.ok(mail.text.includes(link));
    for (const part of [mail.text, mail.html]) {
      assert.ok(part.includes(minutes + " minutes"));
      assert.doesNotMatch(part, /re_test|Private name|unused-token/);
    }
  }
  assert.equal(fetch.mock.callCount(), 2);
});

test("a password change confirmation contains no action token", async () => {
  await onPasswordReset({ user });
  const mail = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.match(mail.subject, /password has been changed/);
  assert.match(mail.text, /didn’t make this change/);
  assert.doesNotMatch(mail.html + mail.text, /href=|token=|https?:/);
});

test("invalid account links, recipients and settings fail before sending", async () => {
  for (const bad of [
    "bad url",
    "https://other.example.com/",
    "https://fake@app.example.com/",
    "http://app.example.com/",
  ]) {
    assert.throws(
      () => sendVerificationEmail({ user, url: bad }),
      /Invalid account email link/,
    );
  }
  await assert.rejects(
    sendEmail("x@example.com,y@example.com", message),
    /recipient/,
  );
  for (const bad of ["", "invalid", from + "\r\nBcc: test@example.com"]) {
    process.env.EMAIL_FROM = bad;
    await assert.rejects(sendEmail(user.email, message), /EMAIL_FROM/);
  }
  process.env.EMAIL_FROM = from;
  delete process.env.RESEND_API_KEY;
  await assert.rejects(sendEmail(user.email, message), /RESEND_API_KEY/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("provider failures omit credentials, links and recipient details", async () => {
  const sensitive = user.email + url + " re_test";
  for (const status of [401, 403, 429, 500]) {
    fetch.mock.mockImplementationOnce(async () =>
      Response.json({ message: sensitive }, { status }),
    );
    await assert.rejects(sendVerificationEmail({ user, url }), {
      message: `Resend rejected email (HTTP ${status}).`,
    });
  }
  fetch.mock.mockImplementationOnce(async () => {
    throw new DOMException(sensitive, "TimeoutError");
  });
  await assert.rejects(sendVerificationEmail({ user, url }), {
    message: "Could not reach Resend.",
  });
  fetch.mock.mockImplementationOnce(async () => Response.json({}));
  await assert.rejects(sendVerificationEmail({ user, url }), /did not confirm/);
});

test("a failed confirmation does not report an already completed reset as failed", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  fetch.mock.mockImplementationOnce(async () =>
    Response.json({ message: user.email }, { status: 403 }),
  );
  await onPasswordReset({ user });
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls[0].arguments, [
    "Could not send the password change notification.",
  ]);
});
