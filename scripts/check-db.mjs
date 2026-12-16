import { projectRoot } from "./with-app-env.mjs";
import { loadServerEnv } from "./server-env.mjs";
import { getPostgresPool } from "../src/lib/postgres.server.mjs";

// Never fall back to PGlite or run schema migrations during a connection check.
loadServerEnv("development", projectRoot());
const url = process.env.DATABASE_URL?.trim();
if (!url) {
  console.error("[db] Set DATABASE_URL to check PostgreSQL.");
  process.exit(1);
}

let pool;
try {
  const { getSql } = await import("../src/lib/db.ts");
  const sql = await getSql();
  pool = getPostgresPool(url);
  const [row] = await sql`SELECT 1 AS connected, current_setting('server_version_num')::int / 10000 AS major`;
  if (row?.connected !== 1) throw new Error();
  console.log(`[db] PostgreSQL ${row.major} connected. Read-only query passed.`);
} catch (error) {
  // A driver error message could contain part of the connection URL.
  console.error("[db] Connection check failed.", error?.code ?? "Check DATABASE_URL and SSL settings.");
  process.exitCode = 1;
} finally {
  await pool?.end();
}
