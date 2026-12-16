import { z } from "zod";
import type { Sql } from "./db";
import { MAX_FREE_RESPONSE_CAP, isFreeResponseCap } from "./free-responses.ts";

// Preserve the previous installation default until an admin saves the limit.
const raw = import.meta.env?.VITE_FREE_RESPONSE_CAP?.trim();
const configured = raw ? Math.floor(Number(raw)) : NaN;
const defaultCap = isFreeResponseCap(configured) ? configured : 10;

export const settingsChange = z
  .object({
    freeResponseCap: z.number().int().min(0).max(MAX_FREE_RESPONSE_CAP),
    revision: z.number().int().nonnegative(),
  })
  .strict();

export type AppSettings = z.infer<typeof settingsChange> & {
  updatedAt: string | null;
  updatedBy: string | null;
};

export async function getTrialLimit(sql: Sql) {
  const [row] = await sql<{ cap: number | null }>`
    SELECT free_response_cap AS cap FROM app_settings WHERE id = 1`;
  return row.cap ?? defaultCap;
}

export async function getSettings(sql: Sql): Promise<AppSettings> {
  const [settings] = await sql<AppSettings>`
    SELECT coalesce(s.free_response_cap, ${defaultCap}) AS "freeResponseCap",
           s.revision, s.updated_at AS "updatedAt", u.name AS "updatedBy"
    FROM app_settings s LEFT JOIN "user" u ON u.id = s.updated_by
    WHERE s.id = 1`;
  if (!settings) throw new Error("Application settings missing");
  return settings;
}

// Recheck the acting administrator at write time. A stale form must never
// silently overwrite another administrator's changes.
export async function updateSettings(
  sql: Sql,
  actorId: string,
  input: z.infer<typeof settingsChange>,
) {
  const [saved] = await sql<AppSettings>`
    WITH actor AS (
      SELECT id, name FROM "user" WHERE id = ${actorId} AND role = 'admin' FOR SHARE
    )
    UPDATE app_settings s
       SET free_response_cap = ${input.freeResponseCap}, revision = s.revision + 1,
           updated_at = now(), updated_by = actor.id
      FROM actor
     WHERE s.id = 1 AND s.revision = ${input.revision}
    RETURNING s.free_response_cap AS "freeResponseCap", s.revision,
              s.updated_at AS "updatedAt", actor.name AS "updatedBy"`;
  return saved;
}
