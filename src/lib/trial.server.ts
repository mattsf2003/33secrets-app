import type { Sql } from "./db";
import { getTrialLimit } from "./settings.server.ts";
import { remainingResponses } from "./free-responses.ts";

export type TrialStatus = {
  freeResponseCap: number;
  used: number;
  pending: number;
  remaining: number;
  access: "trial" | "admin" | "paid" | "transferred";
};

export type TrialIdentity = { userId: string } | { guestHash: string };

type Usage = {
  id: string;
  access: Exclude<TrialStatus["access"], "transferred">;
};
type Reservation = { usageId: string; requestId: string; attemptId: string };

export async function createGuest(sql: Sql, hash: string) {
  const [row] = await sql<{ id: string }>`
    WITH created AS (INSERT INTO trial_usage DEFAULT VALUES RETURNING id)
    INSERT INTO guest_sessions (token_hash, usage_id, expires_at)
    SELECT ${hash}, id, now() + interval '365 days' FROM created
    RETURNING usage_id AS id`;
  return row.id;
}

// The only caller is Better Auth's new-user hook. Keep the same ledger so
// a guest completion that arrives during registration follows the new account.
export async function claimGuest(sql: Sql, hash: string, userId: string) {
  const rows = await sql`
    UPDATE trial_usage t SET user_id = ${userId}
    FROM guest_sessions g
    WHERE g.token_hash = ${hash} AND g.expires_at > now()
      AND t.id = g.usage_id AND t.user_id IS NULL
    RETURNING t.id`;
  return rows.length === 1;
}

// Reserve inside a short READ COMMITTED transaction. A separate count after
// the row lock observes the previous writer's commit even on the last reply.
async function findUsage(sql: Sql, identity: TrialIdentity, lock: boolean) {
  if ("userId" in identity) {
    const select =
      `SELECT t.id,
      CASE WHEN u.role = 'admin' AND u."emailVerified" THEN 'admin'
           WHEN t.paid_until > now() THEN 'paid' ELSE 'trial' END AS access
      FROM trial_usage t JOIN "user" u ON u.id = t.user_id
      WHERE t.user_id = $1` + (lock ? " FOR UPDATE OF t" : "");
    const read = async () =>
      (await sql.query<Usage>(select, [identity.userId]))[0];
    const existing = await read();
    if (existing) return existing;
    await sql`INSERT INTO trial_usage(user_id) VALUES (${identity.userId})
      ON CONFLICT (user_id) DO NOTHING`;
    return read();
  }
  const [row] = await sql.query<Usage>(
    `SELECT t.id, 'trial' AS access FROM trial_usage t
     JOIN guest_sessions g ON g.usage_id = t.id
     WHERE g.token_hash = $1 AND g.expires_at > now() AND t.user_id IS NULL` +
      (lock ? " FOR UPDATE OF t" : ""),
    [identity.guestHash],
  );
  return row;
}

async function summarize(sql: Sql, usage: Usage): Promise<TrialStatus> {
  const freeResponseCap = await getTrialLimit(sql);
  const [counts] = await sql<{ used: number; pending: number }>`
    SELECT count(*) FILTER (WHERE status='succeeded')::integer AS used,
           count(*) FILTER (WHERE status='pending' AND expires_at > now())::integer AS pending
    FROM advisor_requests
    WHERE usage_id = ${usage.id} AND metered AND status IN ('succeeded','pending')`;
  return {
    freeResponseCap,
    ...counts,
    access: usage.access,
    remaining: remainingResponses(
      freeResponseCap,
      counts.used + counts.pending,
    ),
  };
}

export async function trialStatus(sql: Sql, identity: TrialIdentity) {
  const usage = await findUsage(sql, identity, false);
  if (usage) return summarize(sql, usage);
  // Keep a redeemed guest token until it expires. Signing out cannot reset
  // a trial, and the old cookie cannot reveal or consume the account balance.
  if ("guestHash" in identity) {
    const claimed = await sql`SELECT 1 FROM guest_sessions g
      JOIN trial_usage t ON t.id=g.usage_id WHERE g.token_hash=${identity.guestHash}
      AND g.expires_at > now() AND t.user_id IS NOT NULL`;
    if (claimed.length)
      return {
        access: "transferred",
        freeResponseCap: await getTrialLimit(sql),
        used: 0,
        pending: 0,
        remaining: 0,
      } satisfies TrialStatus;
  }
  return null;
}

type Decision =
  | { kind: "reserved"; reservation: Reservation }
  | { kind: "session" | "duplicate" | "busy" | "limit" };

export async function reserveReply(
  sql: Sql,
  identity: TrialIdentity,
  requestId: string,
): Promise<Decision> {
  const usage = await findUsage(sql, identity, true);
  if (!usage) return { kind: "session" };
  await sql`UPDATE advisor_requests SET status='expired', finished_at=now()
    WHERE usage_id = ${usage.id} AND status='pending' AND expires_at <= now()`;
  const [previous] = await sql<{ status: string }>`
    SELECT status FROM advisor_requests WHERE usage_id=${usage.id} AND request_id=${requestId}`;
  if (previous?.status === "succeeded") return { kind: "duplicate" };
  if (previous?.status === "pending") return { kind: "busy" };

  const metered = usage.access === "trial";
  if (metered) {
    const { remaining, pending } = await summarize(sql, usage);
    if (!remaining) return { kind: pending ? "busy" : "limit" };
  }
  const [row] = await sql<{ attempt_id: string }>`
    INSERT INTO advisor_requests (usage_id, request_id, metered, status, expires_at)
    VALUES (${usage.id}, ${requestId}, ${metered}, 'pending', now() + interval '2 minutes')
    ON CONFLICT (usage_id, request_id) DO UPDATE
    SET status='pending', attempt_id=excluded.attempt_id, metered=excluded.metered,
        started_at=now(), expires_at=excluded.expires_at, finished_at=NULL
    WHERE advisor_requests.status IN ('failed','expired')
    RETURNING attempt_id`;
  if (!row) return { kind: "duplicate" };
  return {
    kind: "reserved",
    reservation: { usageId: usage.id, requestId, attemptId: row.attempt_id },
  };
}

// A delayed worker cannot complete a newer attempt or charge an expired slot.
export async function finishReply(
  sql: Sql,
  reservation: Reservation,
  success: boolean,
) {
  const rows = await sql`UPDATE advisor_requests SET
     status = CASE WHEN expires_at <= now() THEN 'expired'
                   WHEN ${success} THEN 'succeeded' ELSE 'failed' END,
     finished_at=now()
     WHERE usage_id=${reservation.usageId} AND request_id=${reservation.requestId}
       AND attempt_id=${reservation.attemptId} AND status='pending'
     RETURNING status`;
  return rows[0]?.status === "succeeded";
}
