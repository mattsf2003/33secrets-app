import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { bootstrapAdmin } from "./bootstrap-admin.mjs";
import { hasPermission, roleField } from "../src/lib/auth/permissions.ts";
import { changeRole } from "../src/lib/auth/roles.server.ts";

test("bootstrap requires a configured email and a separately entered account ID", () => {
  const script = fileURLToPath(
    new URL("./bootstrap-admin.mjs", import.meta.url),
  );
  function run(email, input = "", args = []) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      input,
      timeout: 10000,
      env: {
        ...process.env,
        DATABASE_URL: "invalid",
        INITIAL_ADMIN_EMAIL: email,
      },
    });
    assert.equal(result.status, 1);
    return result;
  }

  for (const email of ["", "invalid@"]) {
    assert.match(run(email).stderr, /Set INITIAL_ADMIN_EMAIL/);
  }
  const legacy = run("owner@example.com", "", ["other@example.com", "a"]);
  assert.match(legacy.stderr, /without arguments/);
  for (const input of ["", "  \n"]) {
    const canceled = run(" Owner@Example.com ", input);
    assert.match(canceled.stdout, /account ID .*owner@example\.com/);
    assert.match(canceled.stderr, /account ID is required/);
  }
});

test("only administrators have the named management permissions", () => {
  assert.equal(roleField.input, false);
  assert.equal(roleField.defaultValue, "customer");
  for (const permission of [
    "administrators:read",
    "administrators:manage",
    "pricing:manage",
    "trial:manage",
    "promotions:manage",
  ]) {
    assert.equal(hasPermission("admin", permission), true);
    for (const role of [undefined, "customer", "other"])
      assert.equal(hasPermission(role, permission), false);
  }
  assert.equal(hasPermission("admin", "other"), false);
});

test("bootstrap, role changes and session revocation use the migrated database", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const migration = (name) =>
    readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8");
  await db.exec(`
    create table _migrations (name text primary key);
    ${migration("0001_advisor_auth.sql")}
    insert into "user" (id, name, email, "emailVerified") values ('a', 'A', 'a@example.com', false);
    ${migration("0002_administrator_roles.sql")}
    insert into "user" (id, name, email, "emailVerified") values ('b', 'B', 'b@example.com', false);
  `);
  const sql = {
    query: async (text, params) => (await db.query(text, params)).rows,
  };
  const roles = async () =>
    (await sql.query('select role from "user" order by id')).map((r) => r.role);
  const session = (id) =>
    db.query(
      `
    insert into "session" (id, token, "userId", "expiresAt", "updatedAt")
    values ($1, $1, $1, now()+interval '1 day', now())
  `,
      [id],
    );
  const sessions = async () =>
    (await sql.query('select id from "session" order by id')).map((r) => r.id);

  assert.deepEqual(await roles(), ["customer", "customer"]);
  await assert.rejects(
    db.exec(`update "user" set role='owner'`),
    /advisor_user_role/,
  );
  await session("a");
  await session("b");
  assert.equal(await bootstrapAdmin(db, "b@example.com", "a"), "no-match");
  assert.deepEqual(await sessions(), ["a", "b"]);
  assert.equal(await bootstrapAdmin(db, "A@example.com", "a"), "promoted");
  assert.deepEqual(await sessions(), ["b"]);
  assert.equal(
    await bootstrapAdmin(db, "b@example.com", "b"),
    "already-configured",
  );

  const target = { id: "b", email: "b@example.com", role: "admin" };
  const self = { id: "a", email: "a@example.com", role: "customer" };
  assert.equal(await changeRole(sql, "a", self), false);
  assert.equal(await changeRole(sql, "b", self), false);
  assert.equal(
    await changeRole(sql, "a", { ...target, email: "a@example.com" }),
    false,
  );
  assert.deepEqual(await roles(), ["admin", "customer"]);
  assert.equal(await changeRole(sql, "a", target), true);
  assert.deepEqual(await sessions(), []);
  await session("a");
  await session("b");
  assert.equal(
    await changeRole(sql, "a", { ...target, role: "customer" }),
    true,
  );
  assert.deepEqual(await sessions(), ["a"]);
  assert.equal(await changeRole(sql, "b", self), false);
  assert.deepEqual(await roles(), ["admin", "customer"]);
});
