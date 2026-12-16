import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { postgresConfig } from "../src/lib/postgres.server.mjs";

const endpoints = [
  "aws-0-region.pooler.supabase.com:5432",
  "aws-0-region.pooler.supabase.com:6543",
  "db.example.supabase.co:5432",
];

for (const endpoint of endpoints) {
  test(`Supabase verifies TLS on ${endpoint} even with URL SSL options`, () => {
    const url = `postgresql://postgres.ref:p%40ss%23%24@${endpoint}/postgres`;
    for (const suffix of ["", "?sslmode=require", "?sslmode=disable", "?ssl=no-verify", "?sslrootcert=missing"]) {
      const config = postgresConfig(url + suffix);
      const client = new pg.Client(config);
      assert.equal(client.ssl.rejectUnauthorized, true);
      const ca = new X509Certificate(client.ssl.ca);
      assert.equal(ca.ca, true);
      assert.match(ca.subject, /Supabase Root 2021 CA/);
      assert.equal(client.password, "p@ss#$");
      assert.equal(config.max, 1);
    }
  });
}

test("preserves unrelated query options and leaves other database providers alone", () => {
  const url = `postgresql://test@${endpoints[0]}/postgres?application_name=advisor&sslmode=require`;
  assert.equal(new pg.Client(postgresConfig(url)).connectionParameters.application_name, "advisor");
  for (const host of ["localhost", "db.example.supabase.co.example.org", "example.neon.tech"]) {
    const connectionString = `postgresql://test@${host}/db`;
    assert.deepEqual(postgresConfig(connectionString), { connectionString });
  }
});

test("invalid URLs fail without echoing credentials", () => {
  assert.throws(() => postgresConfig("postgresql://user:secret@host:invalid/db"), (error) =>
    error.message.includes("Invalid PostgreSQL") && !error.message.includes("secret") && !error.input);
});
