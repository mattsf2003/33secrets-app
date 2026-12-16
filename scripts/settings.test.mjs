import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import {
  getSettings,
  getTrialLimit,
  settingsChange,
  updateSettings,
} from "../src/lib/settings.server.ts";
import {
  isFreeResponseCap,
  remainingResponses,
  trialLabel,
  MAX_FREE_RESPONSE_CAP,
} from "../src/lib/free-responses.ts";

test("trial settings accept zero, reject invalid inputs and never return negative remaining counts", () => {
  for (const value of [
    0,
    1,
    10,
    MAX_FREE_RESPONSE_CAP,
    -1,
    0.01,
    MAX_FREE_RESPONSE_CAP + 1,
    null,
    "5",
    true,
    NaN,
  ]) {
    const valid = [0, 1, 10, MAX_FREE_RESPONSE_CAP].includes(value);
    assert.equal(isFreeResponseCap(value), valid);
    assert.equal(
      settingsChange.safeParse({ freeResponseCap: value, revision: 0 }).success,
      valid,
    );
  }
  assert.equal(
    settingsChange.safeParse({
      freeResponseCap: 2,
      revision: 0,
      updatedBy: "other",
    }).success,
    false,
  );
  assert.equal(settingsChange.safeParse({ freeResponseCap: 2 }).success, false);
  assert.equal(trialLabel(0, 0), "Subscription required");
  assert.equal(trialLabel(1, 1), "1 of 1 free response left");
  assert.equal(remainingResponses(0, 0), 0);
  assert.equal(remainingResponses(10, 9), 1);
  assert.equal(remainingResponses(10, 10), 0);
  assert.equal(remainingResponses(3, 9), 0);
  assert.equal(remainingResponses(12, 9), 3);
});

test("the singleton settings row is private, versioned, and writable only by a current admin", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create table _migrations (name text primary key);
    create role anon;
    create role authenticated;
    create role service_role;
    alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  `);
  for (const name of [
    "0001_advisor_auth.sql",
    "0002_administrator_roles.sql",
    "0003_app_settings.sql",
  ]) {
    await db.exec(
      readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"),
    );
  }
  const sql = async (strings, ...args) => {
    const query = strings.reduce((text, s, i) => text + "$" + i + s);
    return (await db.query(query, args)).rows;
  };
  await db.exec(`insert into "user" (id, name, email, "emailVerified", role) values
    ('a','Taylor','a@example.com',false,'admin'),('b','Jamie','b@example.com',false,'customer')`);
  const access = await sql`select relrowsecurity as rls,
    bool_or(has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE')) as exposed
    from pg_class c cross join pg_roles r where c.oid='app_settings'::regclass
    and r.rolname in ('anon','authenticated','service_role') group by relrowsecurity`;
  assert.deepEqual(access, [{ rls: true, exposed: false }]);
  await assert.rejects(
    db.exec("insert into app_settings (id) values (2)"),
    /check constraint/,
  );
  await assert.rejects(
    db.exec("update app_settings set free_response_cap = -1"),
    /check constraint/,
  );
  const start = await getSettings(sql);
  assert.deepEqual(start, {
    freeResponseCap: 10,
    revision: 0,
    updatedAt: null,
    updatedBy: null,
  });
  assert.equal(await getTrialLimit(sql), 10);
  const change = { freeResponseCap: 0, revision: 0 };
  assert.equal(await updateSettings(sql, "b", change), undefined);
  const saved = await updateSettings(sql, "a", change);
  assert.equal(saved.updatedBy, "Taylor");
  assert.ok(saved.updatedAt);
  assert.equal(saved.revision, 1);
  assert.equal(await getTrialLimit(sql), 0);
  assert.equal(
    await updateSettings(sql, "a", { freeResponseCap: 2, revision: 0 }),
    undefined,
  );
  assert.deepEqual(await getSettings(sql), saved);
  await updateSettings(sql, "a", { freeResponseCap: 5, revision: 1 });
  await db.exec(`update "user" set role='customer' where id='a'`);
  assert.equal(
    await updateSettings(sql, "a", { freeResponseCap: 6, revision: 2 }),
    undefined,
  );
  assert.equal(await getTrialLimit(sql), 5);
});
