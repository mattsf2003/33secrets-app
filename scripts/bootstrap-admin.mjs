import { createInterface } from "node:readline";
import { loadEnv } from "vite";
import { z } from "zod";
import { isMainModule, projectRoot } from "./with-app-env.mjs";
import { getPostgresPool } from "../src/lib/postgres.server.mjs";

// Operator-only. No HTTP handler, account creation, or persistent email allowlist.
export async function bootstrapAdmin(client, email, id) {
  await client.query("BEGIN");
  try {
    // Serialize the empty-admin check with every other promotion.
    await client.query('LOCK TABLE "user" IN SHARE ROW EXCLUSIVE MODE');
    const existing = await client.query(
      `SELECT 1 FROM "user" WHERE role = 'admin' LIMIT 1`,
    );
    if (existing.rows.length) {
      await client.query("ROLLBACK");
      return "already-configured";
    }
    const granted = await client.query(
      `UPDATE "user" SET role = 'admin', "updatedAt" = now()
       WHERE id = $1 AND email = $2 AND role = 'customer' RETURNING id`,
      [id.trim(), email.trim().toLowerCase()],
    );
    if (!granted.rows.length) {
      await client.query("ROLLBACK");
      return "no-match";
    }
    await client.query('DELETE FROM "session" WHERE "userId" = $1', [
      granted.rows[0].id,
    ]);
    await client.query("COMMIT");
    return "promoted";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function promptAccountId(email) {
  const lines = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    lines.setPrompt(`Enter the account ID from Your account for ${email}: `);
    lines.prompt();
    for await (const line of lines) return line.trim();
    return "";
  } finally {
    lines.close();
  }
}

async function main() {
  if (process.argv.length > 2) {
    console.error(
      "Set INITIAL_ADMIN_EMAIL and run npm run admin:bootstrap without arguments.",
    );
    return 1;
  }
  // Keep the first administrator's email local to this command.
  const env = loadEnv("development", projectRoot(), [
    "DATABASE_URL",
    "INITIAL_ADMIN_EMAIL",
  ]);
  const email = env.INITIAL_ADMIN_EMAIL?.trim().toLowerCase();
  if (!z.email().max(254).safeParse(email).success) {
    console.error("Set INITIAL_ADMIN_EMAIL to the registered email address.");
    return 1;
  }
  const url = env.DATABASE_URL?.trim();
  if (!url) {
    console.error("Set DATABASE_URL for the intended PostgreSQL database.");
    return 1;
  }
  const id = await promptAccountId(email);
  if (!id) {
    console.error("An account ID is required. No changes made.");
    return 1;
  }
  const pool = getPostgresPool(url);
  let client;
  try {
    client = await pool.connect();
    const result = await bootstrapAdmin(client, email, id);
    if (result === "promoted") {
      console.log(
        "First administrator granted. Clear INITIAL_ADMIN_EMAIL and sign in again to open /admin.",
      );
      return 0;
    }
    console.error(
      result === "no-match"
        ? "No account matched both values. No changes made."
        : "An administrator already exists. Manage further access at /admin.",
    );
    return 1;
  } finally {
    client?.release();
    await pool.end();
  }
}

if (isMainModule(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(
        "First administrator setup failed. Check the database and migrations.",
        error.code ?? "",
      );
      process.exitCode = 1;
    });
}
