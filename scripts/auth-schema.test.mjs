import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { getAuthTables } from "better-auth/db";
import { roleField } from "../src/lib/auth/permissions.ts";

test("Better Auth migration matches the installed adapter and locks out Data API roles", async () => {
  const db = new PGlite();
  const migrations = ["0001_advisor_auth.sql", "0002_administrator_roles.sql"];
  try {
    await db.exec(`
      create table _migrations (name text primary key);
      create role anon;
      create role authenticated;
      create role service_role;
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    `);
    for (const file of migrations) {
      const sql = readFileSync(
        new URL("../migrations/" + file, import.meta.url),
        "utf8",
      );
      await db.transaction(async (tx) => tx.exec(sql));
    }
    const schema = getAuthTables({
      emailAndPassword: { enabled: true },
      user: { additionalFields: { role: roleField } },
    });
    for (const [table, { fields }] of Object.entries(schema)) {
      const columns = await db.query(
        "select column_name from information_schema.columns where table_schema='public' and table_name=$1",
        [table],
      );
      assert.deepEqual(
        columns.rows.map((c) => c.column_name).sort(),
        ["id", ...Object.keys(fields)].sort(),
      );
      const access = await db.query(
        `
        select relrowsecurity as rls,
          bool_or(has_table_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,DELETE')) as exposed
        from pg_class c cross join pg_roles r
        where c.relnamespace='public'::regnamespace and c.relname=$1
          and r.rolname in ('anon','authenticated','service_role')
        group by relrowsecurity`,
        [table],
      );
      assert.deepEqual(access.rows, [{ rls: true, exposed: false }]);
    }
  } finally {
    await db.close();
  }
});
