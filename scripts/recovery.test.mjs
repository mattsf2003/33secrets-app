import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { betterAuth } from "better-auth";
import { pgliteDialect } from "../src/lib/auth/pglite-dialect.ts";
import { roleField } from "../src/lib/auth/permissions.ts";
import {
  recoveryOptions,
  resetRedirect,
} from "../src/lib/auth/recovery.server.ts";
import { verificationOptions } from "../src/lib/auth/verification.server.ts";
import { trialStatus } from "../src/lib/trial.server.ts";

test("password recovery through Better Auth and the migrated database", async (t) => {
  const origin = "http://localhost:8080";
  const env = process.env;
  process.env = {
    ...env,
    BETTER_AUTH_URL: origin,
    RESEND_API_KEY: "re_fixture",
    EMAIL_FROM: "33 Secrets <onboarding@resend.dev>",
  };
  t.after(() => {
    process.env = env;
  });
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(
    "create table _migrations(name text primary key); create role anon; create role authenticated; create role service_role;",
  );
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort())
    await db.exec(readFileSync(new URL(file, dir), "utf8"));
  const mail = [];
  const provider = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    mail.push(JSON.parse(options.body));
    return Response.json({ id: "accepted" });
  });
  const auth = betterAuth({
    baseURL: origin,
    secret: randomBytes(32).toString("hex"),
    database: { dialect: pgliteDialect(() => db), type: "postgres" },
    user: { additionalFields: { role: roleField } },
    advanced: { ipAddress: { ipAddressHeaders: ["x-real-ip"] } },
    logger: { disabled: true },
    ...recoveryOptions,
    ...verificationOptions,
  });
  const email = "subscriber@example.com";
  const password = randomBytes(18).toString("hex");
  const newPassword = randomBytes(18).toString("hex");
  let ip = "192.0.2.20";
  const request = (path, body, cookie = "") =>
    auth.handler(
      new Request(new URL(path, origin + "/api/auth/"), {
        method: body ? "POST" : "GET",
        headers: {
          origin,
          cookie,
          "x-real-ip": ip,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  const cookie = (r) =>
    r.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  const requestLink = (address = email, redirectTo = "/reset-password") =>
    request("request-password-reset", { email: address, redirectTo });
  const lastLink = () => new URL(mail.at(-1).text.match(/https?:\/\/\S+/)[0]);
  const reset = (token) => request("reset-password", { token, newPassword });
  const register = await request("sign-up/email", {
    email,
    password,
    name: "Subscriber",
  });
  assert.equal(register.status, 200);
  const user = (await register.json()).user;
  const sessionOne = cookie(register);
  const sessionTwo = cookie(
    await request("sign-in/email", { email, password }),
  );
  assert.ok(sessionOne && sessionTwo && sessionOne !== sessionTwo);
  await request(lastLink());
  await db.exec(`
    insert into trial_usage(user_id,paid_until) select id,now()+interval '1 month' from "user";
    insert into advisor_requests(usage_id,request_id,metered,status,expires_at)
      select id,gen_random_uuid(),true,'succeeded',now() from trial_usage;
    insert into stripe_customers(user_id,stripe_customer_id,linked_at) select id,'cus_fixture',now() from "user";
    insert into subscription_prices(stripe_price_id,plan_code,amount_cents,livemode,currency,stripe_product_id)
      values ('price_fixture','monthly',9700,false,'usd','33secrets_unlimited');
    insert into subscriptions(stripe_subscription_id,stripe_customer_id,plan_code,stripe_price_id,status,paid_until)
      select 'sub_fixture','cus_fixture','monthly','price_fixture','active',paid_until from trial_usage;
  `);
  const account = async () =>
    (
      await db.query(`select u.id,u.role,u."emailVerified",t.paid_until,r.request_id,s.stripe_subscription_id,s.status
    from "user" u join trial_usage t on t.user_id=u.id join advisor_requests r on r.usage_id=t.id
    join stripe_customers c on c.user_id=u.id join subscriptions s using(stripe_customer_id)`)
    ).rows;
  const before = await account();
  assert.equal(before.length, 1);
  assert.ok(before[0].emailVerified);
  const query = async (text, params) => (await db.query(text, params)).rows;
  const sql = Object.assign(
    (parts, ...values) =>
      query(
        parts.reduce((s, part, i) => s + "$" + i + part),
        values,
      ),
    { query },
  );
  const allowance = () => trialStatus(sql, { userId: user.id });
  const paid = await allowance();
  assert.equal(paid.access, "paid");
  assert.equal(paid.used, 1);
  mail.length = 0;

  await t.test(
    "unknown addresses see the same response and requests are throttled",
    async () => {
      const missing = await requestLink("unknown@example.com");
      assert.equal(mail.length, 0);
      const found = await requestLink();
      assert.equal(found.status, 200);
      assert.equal(missing.status, found.status);
      assert.deepEqual(await missing.json(), await found.json());
      assert.equal(mail.length, 1);
      assert.ok(mail[0].text.includes("30 minutes"));
      await requestLink();
      assert.equal((await requestLink()).status, 429);
    },
  );

  await t.test(
    "redirects are restricted and expired tokens cannot change a password",
    async () => {
      ip = "192.0.2.21";
      assert.ok((await requestLink(email, "/admin")).status >= 400);
      const url = lastLink();
      const token = url.pathname.split("/").pop();
      const rows = (
        await db.query('select identifier, "expiresAt" from verification')
      ).rows;
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.ok(!row.identifier.includes(token));
        assert.ok(
          Math.abs(row.expiresAt.getTime() - Date.now() - 1800000) < 15000,
        );
      }
      const tampered = new URL(url);
      tampered.searchParams.set("callbackURL", "/admin");
      assert.ok((await request(tampered)).status >= 400);
      await db.exec(
        `update verification set "expiresAt"=now()-interval '1 second'`,
      );
      assert.equal(
        resetRedirect(await request(url)).headers.get("location"),
        "/reset-password?error=INVALID_TOKEN",
      );
      assert.equal((await reset(token)).status, 400);
    },
  );

  await t.test(
    "password change invalidates all sessions and remaining links, preserving paid and trial records",
    async () => {
      ip = "192.0.2.22";
      await requestLink();
      const other = lastLink().pathname.split("/").pop();
      await requestLink();
      const link = lastLink();
      const response = resetRedirect(await request(link));
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      const location = new URL(response.headers.get("location"), origin);
      assert.equal(location.search, "");
      const token = new URLSearchParams(location.hash.slice(1)).get("token");
      assert.ok(token);
      assert.equal(
        (await request("reset-password", { token, newPassword: "short" }))
          .status,
        400,
      );
      const done = await reset(token);
      assert.equal(done.status, 200);
      assert.equal(done.headers.has("set-cookie"), false);
      assert.equal((await reset(token)).status, 400);
      assert.equal((await reset(other)).status, 400);
      for (const session of [sessionOne, sessionTwo])
        assert.equal(
          await (await request("get-session", undefined, session)).json(),
          null,
        );
      assert.equal(
        (await request("sign-in/email", { email, password })).status,
        401,
      );
      const login = await request("sign-in/email", {
        email,
        password: newPassword,
      });
      assert.equal(login.status, 200);
      assert.equal((await login.json()).user.id, user.id);
      assert.deepEqual(await account(), before);
      assert.deepEqual(await allowance(), paid);
      assert.equal(
        mail.filter((m) => m.subject.includes("has been changed")).length,
        1,
      );
      assert.ok(!mail.at(-1).text.includes(newPassword));
    },
  );

  await t.test(
    "simultaneous resets consume one link without revoking another account's session or reset link",
    async () => {
      ip = "192.0.2.24";
      const otherEmail = "trial@example.com";
      const other = await request("sign-up/email", {
        email: otherEmail,
        name: "Trial",
        password: randomBytes(18).toString("hex"),
      });
      assert.equal(other.status, 200);
      const otherCookie = cookie(other);
      const otherId = (await other.json()).user.id;
      const session = async (key) =>
        (await request("get-session", undefined, key)).json();
      const subscriber = await request("sign-in/email", {
        email,
        password: newPassword,
      });
      const subscriberCookie = cookie(subscriber);
      assert.equal((await session(subscriberCookie)).user.id, user.id);
      assert.equal((await requestLink()).status, 200);
      const subscriberLink = lastLink();
      assert.equal((await requestLink(otherEmail)).status, 200);
      assert.deepEqual(mail.at(-1).to, [otherEmail]);
      const token = lastLink().pathname.split("/").pop();
      const sent = mail.length;
      const responses = await Promise.all([reset(token), reset(token)]);
      assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
      assert.equal(mail.length, sent + 1);
      assert.deepEqual(mail.at(-1).to, [otherEmail]);
      assert.equal(await session(otherCookie), null);
      const login = await request("sign-in/email", {
        email: otherEmail,
        password: newPassword,
      });
      const updated = (await login.json()).user;
      assert.equal(updated.id, otherId);
      assert.equal(updated.emailVerified, false);
      assert.equal(
        (await trialStatus(sql, { userId: otherId })).access,
        "trial",
      );
      assert.equal((await session(subscriberCookie)).user.id, user.id);
      const redirect = resetRedirect(await request(subscriberLink));
      assert.ok(
        redirect.headers.get("location")?.startsWith("/reset-password#token="),
      );
      assert.deepEqual(await account(), before);
      assert.deepEqual(await allowance(), paid);
    },
  );

  await t.test(
    "paid access ends with the original trial usage intact",
    async () => {
      await db.exec(`update subscriptions set status='canceled',paid_until=null;
      update trial_usage set paid_until=null where paid_until is not null;`);
      const trial = await allowance();
      assert.equal(trial.access, "trial");
      assert.equal(trial.used, 1);
      assert.equal(trial.remaining, trial.freeResponseCap - 1);
    },
  );

  await t.test("failed mail delivery does not reveal the account", async () => {
    ip = "192.0.2.23";
    const log = t.mock.method(console, "error", () => {});
    provider.mock.mockImplementationOnce(async () =>
      Response.json({ message: email }, { status: 403 }),
    );
    const failed = await requestLink();
    const unknown = await requestLink("missing@example.com");
    assert.equal(failed.status, 200);
    assert.deepEqual(await failed.json(), await unknown.json());
    assert.deepEqual(log.mock.calls[0].arguments, [
      "Could not send password recovery email.",
    ]);
  });
});
