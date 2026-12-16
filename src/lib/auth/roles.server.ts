import type { Sql } from "../db";
import type { Role } from "./permissions";

export type Administrator = { id: string; email: string; name: string };

export async function listAdministrators(sql: Sql) {
  return sql<Administrator>`SELECT id, email, name FROM "user" WHERE role = 'admin' ORDER BY email`;
}

// Lock both accounts in stable order and recheck the actor inside the write.
// Two administrators trying to demote each other cannot remove the last one.
// Revoke the target's existing sessions on either change, including promotion.
export async function changeRole(
  sql: Sql,
  actorId: string,
  target: { id: string; email: string; role: Role },
) {
  if (actorId === target.id) return false;
  const rows = await sql.query<{ id: string }>(
    `WITH locked AS MATERIALIZED (
       SELECT id, email, role FROM "user" WHERE id IN ($1, $2) ORDER BY id FOR UPDATE
     ), changed AS (
       UPDATE "user" u SET role = $4, "updatedAt" = now()
       FROM locked actor, locked target
       WHERE actor.id = $1 AND actor.role = 'admin'
         AND target.id = $2 AND target.email = $3 AND target.role <> $4
         AND u.id = target.id
       RETURNING u.id
     ), revoked AS (
       DELETE FROM "session" WHERE "userId" IN (SELECT id FROM changed)
     )
     SELECT id FROM changed`,
    [actorId, target.id, target.email.toLowerCase(), target.role],
  );
  return rows.length === 1;
}
