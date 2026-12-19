import { z } from "zod";
import {
  HistoryConflict,
  type Manifest,
  type StoredThread,
} from "./history.ts";
import type { Sql } from "./db";
import type { Attachment } from "./attachments";

const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !v.includes("\0"));
const id = text(180).min(1);
const revision = z.int().min(0).max(2147483646);
const photo = z
  .string()
  .max(1_000_000)
  .regex(/^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[a-zA-Z0-9+/]+=*$/);
export const attachmentSchema = z.strictObject({
  id,
  name: text(255),
  kind: z.enum(["image", "video", "doc"]),
  image: photo.optional(),
  preview: photo.optional(),
  text: text(20000).optional(),
  frames: z.array(photo).max(8).optional(),
  frameTimes: z.array(z.number()).max(8).optional(),
  durationSec: z.number().nonnegative().optional(),
});
const message = z.strictObject({
  id,
  role: z.enum(["user", "assistant"]),
  content: text(150000),
  createdAt: z.int().nonnegative(),
  attachmentName: text(4000).optional(),
  feedback: z.enum(["up", "down"]).optional(),
  error: z.boolean().optional(),
  assets: z.array(z.uuid()).max(10),
});
const thread = z.strictObject({
  id,
  title: text(256),
  pinned: z.boolean(),
  updatedAt: z.int().nonnegative(),
  messages: z.array(message).max(5000),
});
const field = text(20000);
const profile = z.strictObject({
  name: field,
  age: field,
  location: field,
  faith: field,
  career: field,
  pets: field,
  notes: field,
  women: z.array(z.strictObject({ id, name: field, details: field })).max(500),
});
export const historyRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list") }),
  z.strictObject({ action: z.literal("read"), id }),
  z.strictObject({ action: z.literal("save"), thread, revision }),
  z.strictObject({
    action: z.literal("remove"),
    id,
    revision: revision.positive(),
  }),
  z.strictObject({ action: z.literal("memory"), profile, revision }),
  z.strictObject({ action: z.literal("upload"), file: attachmentSchema }),
  z.strictObject({ action: z.literal("download"), id: z.uuid() }),
]);
type RequestData = z.infer<typeof historyRequest>;
export type Change = Exclude<RequestData, { action: "upload" | "download" }>;

function next(rows: { revision: number }[]) {
  if (!rows.length) throw new HistoryConflict();
  return rows[0].revision;
}

// Caller supplies a transaction. Claim the revision before replacing any
// content, including edits which intentionally truncate the conversation.
export async function historyOperation(sql: Sql, user: string, change: Change) {
  if (change.action === "list") {
    const threads = await sql<
      Manifest["threads"][number]
    >`select id,revision,deleted from advisor_threads where user_id=${user} order by updated_at desc`;
    const [memory] = await sql<
      NonNullable<Manifest["memory"]>
    >`select revision,profile from advisor_memory where user_id=${user}`;
    return { threads, memory: memory ?? null };
  }
  if (change.action === "read") {
    const [row] = await sql.query<
      Omit<StoredThread, "messages"> & { revision: number }
    >(
      'select id,title,pinned,updated_at as "updatedAt",revision from advisor_threads where user_id=$1 and id=$2 and not deleted for share',
      [user, change.id],
    );
    if (!row) throw new HistoryConflict();
    const messages = await sql.query<{
      message: StoredThread["messages"][number];
    }>(
      "select message from advisor_messages where user_id=$1 and thread_id=$2 order by position",
      [user, change.id],
    );
    const { revision, ...thread } = row;
    return {
      thread: { ...thread, messages: messages.map((r) => r.message) },
      revision,
    };
  }
  if (change.action === "memory") {
    const args = [user, JSON.stringify(change.profile)];
    return next(
      change.revision === 0
        ? await sql.query(
            "insert into advisor_memory(user_id,profile) values($1,$2) on conflict do nothing returning revision",
            args,
          )
        : await sql.query(
            "update advisor_memory set profile=$2,revision=revision+1 where user_id=$1 and revision=$3 returning revision",
            [...args, change.revision],
          ),
    );
  }
  const t = change.action === "save" ? change.thread : null;
  const key = [user, change.action === "remove" ? change.id : change.thread.id];
  const args = [...key, t?.title ?? "", t?.pinned ?? false, t?.updatedAt ?? 0];
  const version = next(
    change.revision === 0
      ? await sql.query(
          "insert into advisor_threads(user_id,id,title,pinned,updated_at) values($1,$2,$3,$4,$5) on conflict do nothing returning revision",
          args,
        )
      : await sql.query(
          "update advisor_threads set title=$3,pinned=$4,updated_at=$5,revision=revision+1,deleted=$6 where user_id=$1 and id=$2 and revision=$7 and not deleted returning revision",
          [...args, !t, change.revision],
        ),
  );
  const files = [...new Set(t?.messages.flatMap((m) => m.assets) ?? [])];
  if (files.length) {
    const claimed = await sql.query(
      "update advisor_files set thread_id=$2 where user_id=$1 and (thread_id is null or thread_id=$2) and id=any($3::uuid[]) returning id",
      [...key, files],
    );
    if (claimed.length !== files.length) throw new HistoryConflict();
  }
  await sql.query(
    "delete from advisor_files where user_id=$1 and thread_id=$2 and not (id=any($3::uuid[]))",
    [...key, files],
  );
  await sql.query(
    "delete from advisor_messages where user_id=$1 and thread_id=$2",
    key,
  );
  if (t)
    await sql.query(
      "insert into advisor_messages(user_id,thread_id,position,message) select $1,$2,ordinality-1,value from jsonb_array_elements($3::jsonb) with ordinality",
      [...key, JSON.stringify(t.messages)],
    );
  return version;
}

export type PrivateStorage = {
  put: (id: string, file: Attachment) => Promise<void>;
  get: (id: string) => Promise<Attachment>;
  remove: (ids: string[]) => Promise<void>;
};

export async function upload(
  sql: Sql,
  user: string,
  file: Attachment,
  storage?: PrivateStorage,
) {
  const id = crypto.randomUUID();
  // Commit the pending row first so even interrupted uploads can be collected.
  await sql.query(
    "insert into advisor_files(id,user_id,payload) values ($1,$2,$3)",
    [id, user, storage ? null : JSON.stringify(file)],
  );
  if (storage) await storage.put(id, file);
  return id;
}

export async function download(
  sql: Sql,
  user: string,
  id: string,
  storage?: PrivateStorage,
) {
  const [row] = await sql.query<{ payload: Attachment | null }>(
    "select payload from advisor_files where user_id=$1 and id=$2 and thread_id is not null",
    [user, id],
  );
  if (!row) throw new HistoryConflict();
  if (row.payload) return row.payload;
  if (!storage) throw new Error("Missing storage configuration");
  return storage.get(id);
}

export async function collectFiles(sql: Sql, storage?: PrivateStorage) {
  await sql.query(
    "delete from advisor_files where id in (select id from advisor_files where thread_id is null and uploaded_at < now()-interval '1 day' limit 100) and thread_id is null",
  );
  if (!storage) return;
  const rows = await sql.query<{ id: string }>(
    "select id from advisor_file_removals limit 100",
  );
  if (!rows.length) return;
  const ids = rows.map((row) => row.id);
  await storage.remove(ids);
  await sql.query(
    "delete from advisor_file_removals where id=any($1::uuid[])",
    [ids],
  );
}
