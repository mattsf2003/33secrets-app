import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  historyOperation,
  historyRequest,
  upload,
  download,
  collectFiles,
} from "../src/lib/history.server.ts";
import { HistoryConflict } from "../src/lib/history.ts";
import { EMPTY_MEMORY } from "../src/lib/memory.ts";
import { privateStorage } from "../src/lib/history-storage.server.ts";

import { createReplica } from "../src/lib/history-sync.ts";
import {
  accountKey,
  claimGuestHistory,
  importHistory,
  guestKey,
  clearAccountDrafts,
} from "../src/lib/history-import.ts";

const db = new PGlite();
function sqlFor(tx) {
  const query = async (text, params) => (await tx.query(text, params)).rows;
  return Object.assign(
    (parts, ...values) =>
      query(
        parts.reduce((a, b, i) => a + "$" + i + b),
        values,
      ),
    { query },
  );
}
const sql = sqlFor(db);
const run = (user, data) =>
  db.transaction((tx) =>
    historyOperation(sqlFor(tx), user, historyRequest.parse(data)),
  );
before(async () => {
  await db.exec(
    "create table _migrations(name text primary key);create role anon;create role authenticated;create role service_role;alter default privileges in schema public grant all on tables to anon,authenticated,service_role;",
  );
  for (const name of readdirSync("migrations")
    .filter((n) => n.endsWith(".sql"))
    .sort())
    await db.exec(readFileSync("migrations/" + name, "utf8"));
  await db.exec(
    `insert into "user"(id,name,email,"emailVerified") values ('A','A','a@example.invalid',false),('B','B','b@example.invalid',true)`,
  );
});
after(() => db.close());
const question = {
  id: "q",
  role: "user",
  createdAt: 1,
  content: "test",
  assets: [],
};
const answer = { ...question, id: "a", role: "assistant", content: "answer" };
const thread = {
  id: "thread",
  title: "Title",
  pinned: false,
  updatedAt: 1,
  messages: [question, answer],
};
const file = {
  id: "f",
  name: "photo.jpg",
  kind: "image",
  image: "data:image/jpeg;base64,AAAA",
};
const save = (thread, revision = 0) => ({ action: "save", thread, revision });
const read = { action: "read", id: "thread" };
const list = { action: "list" };
test("12A private tables deny API roles even with default grants", async () => {
  const rows = await sql.query(
    `select relrowsecurity,has_table_privilege(rolname,pg_class.oid,'select,insert,update,delete') as allowed from pg_class cross join pg_roles where relkind='r' and relname in ('advisor_memory','advisor_messages','advisor_threads','advisor_files','advisor_file_removals') and rolname in ('anon','authenticated','service_role')`,
  );
  assert.equal(rows.length, 15);
  assert.ok(rows.every((row) => row.relrowsecurity && !row.allowed));
});
test("12A untrusted fields, unsafe media and malformed revisions rejected", () => {
  for (const data of [
    { ...list, user: "A" },
    save(thread, -1),
    save({ ...thread, messages: [{ ...question, files: [file] }] }),
    {
      action: "upload",
      file: { ...file, image: "data:image/svg+xml;base64,AAAA" },
    },
    { action: "upload", file: { ...file, name: "a".repeat(256) } },
  ])
    assert.equal(historyRequest.safeParse(data).success, false);
});
test("12B account isolation, ordered messages, edits, pin, feedback and stale write rollback", async () => {
  assert.equal(await run("A", save(thread)), 1);
  await assert.rejects(run("B", read), HistoryConflict);
  assert.deepEqual(await run("B", list), { threads: [], memory: null });
  await run("B", save({ ...thread, title: "Other" }));
  const edited = {
    ...thread,
    title: "New",
    pinned: true,
    messages: [question, { ...answer, feedback: "up", content: "Short" }],
  };
  assert.equal(await run("A", save(edited, 1)), 2);
  await assert.rejects(run("A", save(thread, 1)), HistoryConflict);
  const result = await run("A", read);
  assert.deepEqual(
    { ...result.thread, updatedAt: Number(result.thread.updatedAt) },
    edited,
  );
  assert.equal((await run("B", read)).thread.title, "Other");
});
test("12C memory survives independently, clear cannot be undone by stale clients", async () => {
  const profile = {
    ...EMPTY_MEMORY,
    name: "Sample",
    women: [{ id: "1", name: "Jo", details: "coffee" }],
  };
  await run("A", { action: "memory", profile, revision: 0 });
  assert.deepEqual((await run("A", list)).memory.profile, profile);
  assert.equal((await run("B", list)).memory, null);
  await run("A", { action: "memory", profile: EMPTY_MEMORY, revision: 1 });
  await assert.rejects(
    run("A", { action: "memory", profile, revision: 1 }),
    HistoryConflict,
  );
  assert.deepEqual((await run("A", list)).memory.profile, EMPTY_MEMORY);
});
test("12E attachment ownership, edit cleanup and deletion tombstones", async () => {
  const asset = await upload(sql, "A", file);
  await assert.rejects(download(sql, "A", asset), HistoryConflict);
  const attached = { ...thread, messages: [{ ...question, assets: [asset] }] };
  await assert.rejects(run("B", save(attached, 1)), HistoryConflict);
  assert.equal((await run("B", read)).revision, 1);
  await run("A", save(attached, 2));
  assert.deepEqual(await download(sql, "A", asset), file);
  await assert.rejects(download(sql, "B", asset), HistoryConflict);
  await run("A", save(thread, 3));
  await assert.rejects(download(sql, "A", asset), HistoryConflict);
  await run("A", { action: "remove", id: "thread", revision: 4 });
  await assert.rejects(run("A", save(thread)), HistoryConflict);
  await assert.rejects(run("A", save(thread, 5)), HistoryConflict);
  await assert.rejects(run("A", read), HistoryConflict);
  assert.deepEqual(
    await sql.query(
      "select title,deleted from advisor_threads where user_id='A'",
    ),
    [{ title: "", deleted: true }],
  );
  assert.equal(
    (await sql.query("select * from advisor_messages where user_id='A'"))
      .length,
    0,
  );
});
test("12E fail closed when deployed and retry private object deletion after account cascade", async () => {
  assert.throws(() => privateStorage({ VERCEL: "1" }));
  assert.throws(() =>
    privateStorage({ SUPABASE_URL: "https://example.invalid" }),
  );
  const objects = new Map();
  const store = {
    put: (id, file) => objects.set(id, file),
    get: (id) => objects.get(id),
    remove: (ids) => ids.forEach((id) => objects.delete(id)),
  };
  const asset = await upload(sql, "B", file, store);
  const abandoned = await upload(sql, "B", file, store);
  await run(
    "B",
    save({ ...thread, messages: [{ ...question, assets: [asset] }] }, 1),
  );
  assert.deepEqual(await download(sql, "B", asset, store), file);
  await sql.query(
    "update advisor_files set uploaded_at=now()-interval '2 days'",
  );
  await collectFiles(sql, store);
  assert.ok(!objects.has(abandoned) && objects.has(asset));
  await db.exec(`delete from "user" where id='B'`);
  await assert.rejects(
    collectFiles(sql, {
      remove() {
        throw new Error("offline");
      },
    }),
  );
  await collectFiles(sql, store);
  assert.equal(objects.size, 0);
});
function cache() {
  const map = new Map();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
    removeItem: (k) => map.delete(k),
    get length() {
      return map.size;
    },
    key: (i) => Array.from(map.keys())[i],
  };
}
const local = cache(),
  session = cache();
const example = {
  ...thread,
  id: "guest",
  messages: [
    {
      id: "q",
      role: "user",
      createdAt: 1,
      content: "Hi",
      files: [
        { ...file, preview: file.image },
        { id: "d", name: "notes", kind: "doc", text: "Text" },
        {
          id: "v",
          name: "clip",
          kind: "video",
          frames: [file.image],
          frameTimes: [0],
        },
      ],
    },
  ],
};
const snapshot = JSON.stringify({
  state: {
    threads: [example],
    activeId: "guest",
    memory: { ...EMPTY_MEMORY, name: "Guest" },
  },
});
const api = {
  list: () => run("C", list),
  read: async (id) => {
    const response = await run("C", { action: "read", id });
    response.thread.updatedAt = Number(response.thread.updatedAt);
    return response;
  },
  save: (thread, revision) => run("C", save(thread, revision)),
  remove: (id, revision) => run("C", { action: "remove", id, revision }),
  memory: (profile, revision) =>
    run("C", { action: "memory", profile, revision }),
  upload: (file) => upload(sql, "C", file),
  download: (id) => download(sql, "C", id),
};
function device(client = api, alive, refresh) {
  const state = { threads: [], memory: EMPTY_MEMORY, activeId: null };
  const notices = [];
  const replica = createReplica(
    client,
    {
      getState: () => state,
      setState: (change) => Object.assign(state, change),
    },
    (s) => notices.push(s),
    alive,
    refresh,
  );
  return { ...replica, state, notices };
}
test("12D ordinary sign-in never picks up guest history, failed registration transfer retries only for its owner", async () => {
  await db.exec(
    `insert into "user"(id,name,email,"emailVerified") values ('C','C','c@example.invalid',false)`,
  );
  local.setItem(guestKey, snapshot);
  session.setItem(guestKey + "-checkout-draft", "draft");
  const c = device();
  await importHistory("C", c.migrate, local, session);
  assert.equal((await api.list()).threads.length, 0);
  assert.equal(local.getItem(guestKey), snapshot);
  await assert.rejects(
    claimGuestHistory(
      "C",
      {
        ...api,
        memory: async () => {
          throw new Error("offline");
        },
      },
      local,
      session,
    ),
  );
  assert.equal(local.getItem(accountKey("C")), snapshot);
  assert.equal(local.getItem(guestKey), null);
  assert.equal(session.getItem(accountKey("C") + "-checkout-draft"), "draft");
  await importHistory("A", assert.fail, local, session);
  await importHistory("C", c.migrate, local, session);
  assert.equal(local.getItem(accountKey("C")), null);
  assert.equal(session.getItem(accountKey("C") + "-active"), "guest");
  assert.equal((await api.list()).threads.length, 1);
  assert.equal((await api.list()).memory.profile.name, "Guest");
});
test("12E photos, document text and sampled frames round-trip without reupload on a pin", async () => {
  const d = device({ ...api, upload: assert.fail });
  await d.pull(true);
  assert.equal(d.state.threads[0].messages[0].files, undefined);
  d.state.activeId = "guest";
  await d.sync();
  const [thread] = d.state.threads;
  const [photo, doc, video] = thread.messages[0].files;
  assert.equal(photo.preview, file.image);
  assert.equal(doc.text, "Text");
  assert.equal(video.frames[0], file.image);
  assert.deepEqual(video.frameTimes, [0]);
  d.state.threads = [{ ...thread, pinned: true }];
  await d.sync();
  assert.equal(d.dirty(), false);
});
test("12E a Storage outage leaves text usable and allows retry", async () => {
  let unavailable = true;
  const d = device({
    ...api,
    download: (id) => {
      if (unavailable) throw new Error("offline");
      return api.download(id);
    },
  });
  await d.pull(true);
  d.state.activeId = "guest";
  await assert.rejects(d.sync(), /offline/);
  assert.equal(d.state.threads[0].messages[0].content, "Hi");
  assert.equal(d.dirty(), false);
  unavailable = false;
  await d.sync();
  assert.equal(d.state.threads[0].messages[0].files[0].image, file.image);
});
test("12F refresh waits while editing, then reads the remote change", async () => {
  let editing = false;
  const a = device(),
    b = device(
      api,
      () => true,
      () => !editing,
    );
  await a.pull(true);
  await b.pull(true);
  editing = true;
  a.state.threads = [{ ...a.state.threads[0], title: "Revised" }];
  await a.sync();
  await b.sync(true);
  assert.equal(b.state.threads[0].title, "Title");
  editing = false;
  await b.sync(true);
  assert.equal(b.state.threads[0].title, "Revised");
});
test("12F two devices preserve independent edits and fork simultaneous edits", async () => {
  const a = device(),
    b = device();
  await a.pull(true);
  await b.pull(true);
  a.state.memory = { ...a.state.memory, age: "37" };
  b.state.threads = [{ ...b.state.threads[0], title: "First" }];
  await a.sync();
  await b.sync(true);
  await a.sync(true);
  assert.equal(b.state.memory.age, "37");
  assert.equal(a.state.threads[0].title, "First");
  a.state.threads = [{ ...a.state.threads[0], title: "Device A" }];
  b.state.threads = [{ ...b.state.threads[0], title: "Device B" }];
  b.state.activeId = "guest";
  await a.sync();
  await b.sync();
  assert.equal(b.notices.length, 1);
  assert.notEqual(b.state.activeId, "guest");
  await a.sync(true);
  assert.deepEqual(a.state.threads.map((t) => t.title).sort(), [
    "Device A",
    "Device B (copy)",
  ]);
});
test("12F acknowledge in-flight edits and recover from lost response without duplicating chat", async () => {
  let sent = false;
  const d = device({
    ...api,
    save: async (t, r) => {
      const version = await api.save(t, r);
      if (!sent) {
        sent = true;
        d.state.threads = [
          { ...d.state.threads[0], title: "Later" },
          ...d.state.threads.slice(1),
        ];
      }
      return version;
    },
  });
  await d.pull(true);
  d.state.threads = [
    { ...d.state.threads[0], title: "Earlier" },
    ...d.state.threads.slice(1),
  ];
  await d.sync();
  assert.equal((await api.read(d.state.threads[0].id)).thread.title, "Later");
  const lost = device({
    ...api,
    save: async (t, r) => {
      const version = await api.save(t, r);
      if (version) throw new Error("lost ack");
    },
  });
  await lost.pull(true);
  lost.state.threads = [
    { ...lost.state.threads[0], title: "Final" },
    ...lost.state.threads.slice(1),
  ];
  await assert.rejects(lost.sync());
  assert.ok(lost.dirty());
  await lost.sync(true);
  assert.equal(lost.state.threads.length, 2);
  assert.equal(lost.notices.length, 0);
  assert.equal(lost.dirty(), false);
});
test("12G remote deletion and cleared memory win against stale edits", async () => {
  const a = device(),
    b = device();
  await a.pull(true);
  await b.pull(true);
  a.state.threads = [];
  a.state.memory = EMPTY_MEMORY;
  b.state.activeId = "guest";
  b.state.memory = { ...b.state.memory, age: "42" };
  b.state.threads = b.state.threads.map((t) => ({ ...t, pinned: false }));
  await a.sync();
  await b.sync();
  assert.deepEqual(b.state.threads, []);
  assert.equal(b.state.activeId, null);
  assert.deepEqual(b.state.memory, EMPTY_MEMORY);
  assert.ok(b.notices.length > 0);
});
test("12G sign-out clears tab data without affecting guests or unrelated keys", () => {
  session.setItem("other", "ok");
  session.setItem(guestKey + "-last-prompt", "guest");
  clearAccountDrafts(session);
  assert.equal(session.getItem(accountKey("C") + "-checkout-draft"), null);
  assert.equal(session.getItem(accountKey("C") + "-active"), null);
  assert.equal(session.getItem("other"), "ok");
  assert.equal(session.getItem(guestKey + "-last-prompt"), "guest");
});
test("12H old snapshots cannot resurrect chats or memory, invalid data remains recoverable", async () => {
  local.setItem(accountKey("C"), snapshot);
  const c = device();
  await importHistory("C", c.migrate, local, session);
  await c.pull(true);
  assert.deepEqual(c.state.threads, []);
  assert.deepEqual(c.state.memory, EMPTY_MEMORY);
  local.setItem(accountKey("C"), "{");
  await assert.rejects(importHistory("C", c.migrate, local, session));
  assert.equal(local.getItem(accountKey("C")), "{");
});
test("12H interrupted imports retain the original browser snapshot", async () => {
  const d = device(api, () => false);
  local.setItem(accountKey("C"), snapshot);
  await assert.rejects(
    importHistory("C", d.migrate, local, session),
    /interrupted/,
  );
  assert.equal(local.getItem(accountKey("C")), snapshot);
});
test("12E SDK refuses public buckets and round-trips processed objects through a private bucket", async () => {
  let isPublic = true,
    stored;
  const env = {
    SUPABASE_URL: "https://storage.example.invalid",
    SUPABASE_SECRET_KEY: "sb_secret_test",
    SUPABASE_ADVISOR_BUCKET: "private-advisor",
  };
  const storage = privateStorage(env, async (url, options) => {
    const path = new URL(url).pathname;
    assert.equal(
      new Headers(options.headers).get("apikey"),
      env.SUPABASE_SECRET_KEY,
    );
    if (path.endsWith("/bucket/private-advisor"))
      return Response.json({ public: isPublic });
    assert.ok(path.includes("/object/"));
    if (options.method === "POST") {
      stored = options.body;
      return Response.json({ Key: "private-advisor/id" });
    }
    if (options.method === "DELETE") {
      stored = null;
      return Response.json([]);
    }
    return new Response(stored);
  });
  await assert.rejects(storage.put("id", file), /private bucket/);
  assert.equal(stored, undefined);
  isPublic = false;
  await storage.put("id", file);
  assert.deepEqual(await storage.get("id"), file);
  await storage.remove(["id"]);
  assert.equal(stored, null);
});
