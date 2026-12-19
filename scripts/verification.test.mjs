import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createEmailVerificationToken } from "better-auth/api";
import { verificationOptions } from "../src/lib/auth/verification.server.ts";
import {
  verificationCallback,
  accountDestination,
} from "../src/lib/auth/verification.ts";

const origin = "http://localhost:8080";
const secret = randomBytes(32).toString("hex");
const email = "buyer@example.com";
const callbackURL = "/login?verification=complete&plan=monthly";

function fixture(t, ip) {
  const env = process.env;
  process.env = {
    ...env,
    BETTER_AUTH_URL: origin,
    RESEND_API_KEY: "re_fake",
    EMAIL_FROM: "33 Secrets <onboarding@resend.dev>",
  };
  t.after(() => {
    process.env = env;
  });
  const mail = [];
  const provider = t.mock.method(
    globalThis,
    "fetch",
    async (endpoint, options) => {
      assert.equal(endpoint, "https://api.resend.com/emails");
      mail.push(JSON.parse(options.body));
      return Response.json({ id: "accepted" });
    },
  );
  const auth = betterAuth({
    baseURL: origin,
    secret,
    logger: { disabled: true },
    database: memoryAdapter({
      user: [],
      session: [],
      account: [],
      verification: [],
    }),
    emailAndPassword: { enabled: true },
    advanced: { ipAddress: { ipAddressHeaders: ["x-real-ip"] } },
    ...verificationOptions,
  });
  let cookie = "";
  const request = (path, body, signedIn = true) =>
    auth.handler(
      new Request(new URL(path, origin + "/api/auth/"), {
        method: body ? "POST" : "GET",
        headers: {
          origin,
          "content-type": "application/json",
          "x-real-ip": ip,
          ...(signedIn ? { cookie } : {}),
        },
        body: JSON.stringify(body),
      }),
    );
  async function register() {
    const result = await request("sign-up/email", {
      email,
      name: "Buyer",
      password: randomBytes(18).toString("hex"),
      callbackURL,
    });
    assert.equal(result.status, 200);
    cookie = result.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    assert.ok(cookie);
    return result;
  }
  async function current() {
    return (await (await request("get-session")).json()).user;
  }
  const resend = () =>
    request("send-verification-email", { email, callbackURL });
  return { register, request, resend, current, mail, provider };
}

test("sign-up verifies the same account without signing in another browser", async (t) => {
  const { mail, register, request, current, resend } = fixture(t, "192.0.2.1");
  await register();
  const original = await current();
  assert.equal(original.emailVerified, false);
  assert.equal(mail.length, 1);
  assert.deepEqual(mail[0].to, [email]);
  const link = new URL(mail[0].text.match(/https?:\/\/\S+/)[0]);
  assert.equal(link.searchParams.get("callbackURL"), callbackURL);
  const payload = JSON.parse(
    Buffer.from(link.searchParams.get("token").split(".")[1], "base64url"),
  );
  assert.ok(Math.abs(payload.exp - Math.floor(Date.now() / 1000) - 3600) < 10);
  const response = await request(link, undefined, false);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), callbackURL);
  assert.equal(response.headers.has("set-cookie"), false);
  const verified = await current();
  assert.equal(verified.id, original.id);
  assert.equal(verified.emailVerified, true);
  // Reopening a confirmation in another browser must never log it in.
  const replay = await request(link, undefined, false);
  assert.equal(replay.status, 302);
  assert.equal(replay.headers.get("location"), callbackURL);
  assert.equal(replay.headers.has("set-cookie"), false);
  assert.equal(
    await (await request("get-session", undefined, false)).json(),
    null,
  );
  assert.equal((await current()).id, original.id);
  assert.equal((await resend()).status, 400);
  assert.equal(mail.length, 1);
});

test("invalid or expired links and off-site redirects cannot grant access", async (t) => {
  const { register, request, current, mail } = fixture(t, "192.0.2.2");
  await register();
  for (const token of [
    "bad",
    await createEmailVerificationToken(secret, email, undefined, -30),
  ]) {
    const result = await request(
      "verify-email?" + new URLSearchParams({ token, callbackURL }),
    );
    assert.equal(result.status, 302);
    assert.match(
      result.headers.get("location"),
      /error=(TOKEN_EXPIRED|INVALID_TOKEN)/,
    );
  }
  const link = new URL(mail[0].text.match(/https?:\/\/\S+/)[0]);
  link.searchParams.set("callbackURL", "https://elsewhere.example/");
  assert.ok((await request(link)).status >= 400);
  assert.equal((await current()).emailVerified, false);
});

test("only the signed-in account can resend and requests are throttled", async (t) => {
  const { register, request, resend, mail } = fixture(t, "192.0.2.3");
  await register();
  assert.equal(
    (await request("send-verification-email", { email }, false)).status,
    401,
  );
  assert.equal(
    (await request("send-verification-email", { email: "other@example.com" }))
      .status,
    400,
  );
  assert.equal((await resend()).status, 200);
  assert.equal(mail.length, 2);
  assert.equal((await resend()).status, 429);
});

test("registration survives provider failure and a resend can recover", async (t) => {
  const { register, current, resend, provider, mail } = fixture(t, "192.0.2.4");
  const fail = async () => Response.json({ message: email }, { status: 403 });
  provider.mock.mockImplementationOnce(fail);
  const result = await register();
  assert.equal(result.headers.get("x-verification-delivery"), "failed");
  assert.equal((await current()).emailVerified, false);
  provider.mock.mockImplementationOnce(fail);
  assert.equal((await resend()).status, 503);
  assert.equal((await resend()).status, 200);
  assert.equal(mail.length, 1);
});

test("account destinations preserve only known local routes, with no checkout ID or promo in email", () => {
  const params = (value) => new URLSearchParams(value);
  assert.equal(
    verificationCallback(params("plan=monthly&code=private")),
    callbackURL,
  );
  assert.equal(
    verificationCallback(params("checkout=cs_test_ABC123")),
    "/login?verification=complete",
  );
  assert.equal(
    accountDestination(params("checkout=cs_test_ABC123"), false),
    "/checkout?session_id=cs_test_ABC123",
  );
  assert.equal(
    accountDestination(params("plan=annual"), false),
    "/#plans-annual",
  );
  assert.equal(
    accountDestination(params("checkout=cs_live_ABC123"), false),
    "/checkout?session_id=cs_live_ABC123",
  );
  assert.equal(
    verificationCallback(params("checkout=cs_live_ABC123")),
    "/login?verification=complete",
  );
  for (const id of [
    "cs_live_",
    "cs_unknown_ABC",
    "cs_live_abc/other",
    "cs_live_" + "a".repeat(250),
  ])
    assert.equal(accountDestination(params("checkout=" + id), false), "/");
  assert.equal(accountDestination(params("from=admin"), true), "/admin");
  assert.equal(
    accountDestination(params("from=admin&plan=//example.com"), false),
    "/",
  );
});
