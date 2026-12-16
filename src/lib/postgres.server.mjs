import pg from "pg";
import { supabaseCA } from "./supabase-ca.mjs";

/**
 * @param {string} connectionString
 * @returns {import("pg").PoolConfig}
 */
export function postgresConfig(connectionString) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    // A URL parsing exception can contain the entire password.
    throw new Error("Invalid PostgreSQL connection URL.");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname) {
    throw new Error("Expected a PostgreSQL connection URL with a hostname.");
  }

  const host = url.hostname.toLowerCase();
  if (!host.endsWith(".pooler.supabase.com") && !host.endsWith(".supabase.co")) {
    return { connectionString };
  }

  // pg parses URL options last. Keep even sslmode=require from replacing
  // the CA or weakening hostname and certificate checks.
  for (const key of ["ssl", "sslmode", "sslcert", "sslkey", "sslrootcert"]) {
    url.searchParams.delete(key);
  }
  return {
    connectionString: url.toString(),
    ssl: { ca: supabaseCA, rejectUnauthorized: true },
    connectionTimeoutMillis: 10000,
    max: 1,
  };
}

/** @type {typeof globalThis & { __advisorPool?: import("pg").Pool }} */
const runtime = globalThis;

/** Share one pool across application SQL, Better Auth and dev hot reloads.
 * @param {string} connectionString
 */
export function getPostgresPool(connectionString) {
  if (!runtime.__advisorPool) {
    const pool = new pg.Pool(postgresConfig(connectionString));
    pool.on("error", () => console.error("[db] Idle PostgreSQL connection lost."));
    runtime.__advisorPool = pool;
  }
  return runtime.__advisorPool;
}
