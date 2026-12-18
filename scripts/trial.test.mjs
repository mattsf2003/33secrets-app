import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { createCapacityGuard } from "../src/lib/advisor-capacity.ts";
import {
  claimGuest,
  createGuest,
  finishReply,
  reserveReply,
  trialStatus,
} from "../src/lib/trial.server.ts";

function sqlFor(db) {
  const query = async (text, params) => (await db.query(text, params)).rows;
  const sql = (parts, ...values) =>
    query(
      parts.reduce((a, b, i) => a + "$" + i + b),
      values,
    );
  return Object.assign(sql, { query });
}

test("server-side lifetime allowance", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`create table _migrations(name text primary key);
    create role anon; create role authenticated; create role service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;`);
  for (const name of [
    "0001_advisor_auth",
    "0002_administrator_roles",
    "0003_app_settings",
    "0004_trial_usage",
  ]) {
    await db.exec(
      readFileSync(
        new URL("../migrations/" + name + ".sql", import.meta.url),
        "utf8",
      ),
    );
  }
  const sql = sqlFor(db);
  const reserve = (owner, id = randomUUID()) =>
    db.transaction((tx) => reserveReply(sqlFor(tx), owner, id));
  const cap = (n) => sql`update app_settings set free_response_cap=${n}`;
  const guest = { guestHash: "guest" };
  const user = { userId: "new" };
  await db.exec(`insert into "user"(id,name,email,"emailVerified",role) values
    ('new','New','new@example.com',false,'customer'),
    ('other','Other','other@example.com',false,'customer'),
    ('admin','Admin','admin@example.com',false,'admin')`);
  await t.test("Supabase API roles have no table privileges", async () => {
    const rows =
      await sql`select relname from pg_class c where c.relname in ('guest_sessions','trial_usage','advisor_requests')
      and relrowsecurity and not exists (select from pg_roles r where rolname in ('anon','authenticated','service_role')
      and has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE'))`;
    assert.equal(rows.length, 3);
  });
  await t.test(
    "unknown guests cannot reserve and zero prevents a first call",
    async () => {
      assert.equal((await reserve(guest)).kind, "session");
      await createGuest(sql, guest.guestHash);
      await cap(0);
      assert.equal((await reserve(guest)).kind, "limit");
    },
  );
  await t.test(
    "concurrent final slot, failure release, retry and duplicate delivery",
    async () => {
      await cap(1);
      const results = await Promise.all([reserve(guest), reserve(guest)]);
      assert.deepEqual(results.map((r) => r.kind).sort(), ["busy", "reserved"]);
      const { reservation } = results.find((r) => r.kind === "reserved");
      assert.equal((await reserve(guest, reservation.requestId)).kind, "busy");
      assert.equal((await trialStatus(sql, guest)).pending, 1);
      await finishReply(sql, reservation, false);
      assert.equal((await trialStatus(sql, guest)).remaining, 1);
      const retry = await reserve(guest, reservation.requestId);
      assert.equal(await finishReply(sql, reservation, true), false);
      assert.equal(await finishReply(sql, retry.reservation, true), true);
      assert.equal(await finishReply(sql, retry.reservation, true), false);
      assert.equal(
        (await reserve(guest, reservation.requestId)).kind,
        "duplicate",
      );
      assert.equal((await reserve(guest)).kind, "limit");
    },
  );
  await t.test(
    "expired attempts free the slot and cannot settle a later retry",
    async () => {
      await cap(2);
      const { reservation } = await reserve(guest);
      await sql`update advisor_requests set expires_at=now()-interval '1 second' where status='pending'`;
      assert.equal((await trialStatus(sql, guest)).remaining, 1);
      const retry = await reserve(guest, reservation.requestId);
      assert.equal(await finishReply(sql, reservation, true), false);
      await finishReply(sql, retry.reservation, false);
    },
  );
  await t.test(
    "registration moves completed and pending usage exactly once",
    async () => {
      const { reservation } = await reserve(guest);
      assert.equal(await claimGuest(sql, guest.guestHash, user.userId), true);
      assert.equal(await claimGuest(sql, guest.guestHash, "other"), false);
      assert.deepEqual(await trialStatus(sql, guest), {
        access: "transferred",
        freeResponseCap: 2,
        used: 0,
        pending: 0,
        remaining: 0,
      });
      assert.equal((await reserve(guest)).kind, "session");
      assert.equal((await trialStatus(sql, user)).pending, 1);
      await finishReply(sql, reservation, true);
      assert.equal((await trialStatus(sql, user)).used, 2);
      assert.equal((await trialStatus(sql, { userId: "other" })).used, 0);
      assert.equal((await reserve(user)).kind, "limit");
      await cap(5);
      assert.equal((await trialStatus(sql, user)).remaining, 3);
    },
  );
  await t.test(
    "admins and paid customers are unlimited, expiry restores original usage",
    async () => {
      await cap(0);
      const admin = { userId: "admin" };
      assert.equal((await trialStatus(sql, admin)).access, "trial");
      assert.equal((await reserve(admin)).kind, "limit");
      await sql`update "user" set "emailVerified"=true where id='admin'`;
      await sql`update trial_usage set paid_until=now()+interval '1 hour' where user_id='new'`;
      for (const owner of [admin, user]) {
        const { reservation } = await reserve(owner);
        assert.equal(await finishReply(sql, reservation, true), true);
      }
      assert.equal((await trialStatus(sql, admin)).access, "admin");
      assert.equal((await trialStatus(sql, admin)).used, 0);
      assert.equal((await trialStatus(sql, user)).access, "paid");
      await sql`update trial_usage set paid_until=now()-interval '1 second' where user_id='new'`;
      assert.equal((await reserve(user)).kind, "limit");
      await cap(5);
      assert.deepEqual(await trialStatus(sql, user), {
        used: 2,
        pending: 0,
        remaining: 3,
        freeResponseCap: 5,
        access: "trial",
      });
    },
  );
  await t.test("a shared 429 releases both guests' reservations and recovery charges only the retry", async (t) => {
    t.mock.method(console, "warn", () => {});
    const guard = createCapacityGuard();
    const guests = [{ guestHash: "first" }, { guestHash: "second" }];
    for (const guest of guests) await createGuest(sql, guest.guestHash);
    const attempts = await Promise.all(guests.map(guest => reserve(guest)));
    const failures = [
      guard.throttle("chat", "test", new Headers({ "Retry-After": "12" }), 0),
      guard.check("chat", "test", 1000),
    ];
    for (const [i, attempt] of attempts.entries()) {
      assert.equal(failures[i].reason, "rate-limit");
      await finishReply(sql, attempt.reservation, failures[i].ok);
      const status = await trialStatus(sql, guests[i]);
      assert.equal(status.pending, 0);
      assert.equal(status.remaining, status.freeResponseCap);
    }
    assert.equal(guard.check("chat", "test", 12000), undefined);
    const retry = await reserve(guests[0]);
    await finishReply(sql, retry.reservation, true);
    assert.equal((await trialStatus(sql, guests[0])).used, 1);
    assert.equal((await trialStatus(sql, guests[1])).used, 0);
  });
});
