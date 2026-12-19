import { filesFromLegacy, photoUrls, type Attachment } from "./attachments.ts";
import {
  HistoryConflict,
  type HistoryApi,
  type StoredMessage,
  type StoredThread,
} from "./history.ts";
import { EMPTY_MEMORY, memoryIsEmpty, type MemoryProfile } from "./memory.ts";
import type { ChatMessage, Thread } from "./store";

export type HistoryState = {
  threads: Thread[];
  memory: MemoryProfile;
  activeId: string | null;
};
type Store = {
  getState: () => HistoryState;
  setState: (change: Partial<HistoryState>) => void;
};

function compact(file: Attachment) {
  const { preview, ...rest } = file;
  return preview === file.image || preview === file.frames?.[0] ? rest : file;
}
function expand(file: Attachment) {
  return { ...file, preview: file.preview ?? file.image ?? file.frames?.[0] };
}
// JSONB may reorder keys. Compare values after a lost acknowledgement
// without reuploading any media or awaiting another network request.
function comparable(thread: StoredThread | undefined) {
  return JSON.stringify(thread, (key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((k) => [k, value[k]]),
      );
    }
    return value;
  });
}

// Immutable objects are the acknowledgement boundary. A change made while
// an earlier request is in flight must still be dirty when it returns.
export function createReplica(
  api: HistoryApi,
  store: Store,
  notice: (message: string) => void,
  alive = () => true,
  canRefresh = () => true,
) {
  const known = new Map<string, { revision: number; thread?: Thread }>();
  const submitted = new WeakMap<Thread, StoredThread>();
  const assets = new WeakMap<Attachment, { thread: string; id: string }>();
  let memory = EMPTY_MEMORY,
    memoryRevision = 0;

  async function encode(thread: Thread): Promise<StoredThread> {
    const messages: StoredMessage[] = [];
    for (const {
      images,
      files,
      pendingAssets,
      ...message
    } of thread.messages) {
      const ids: string[] = [];
      if (pendingAssets) {
        for (const id of pendingAssets.ids) {
          ids.push(
            pendingAssets.thread === thread.id
              ? id
              : await api.upload(await api.download(id)),
          );
        }
      }
      for (const file of files?.length
        ? files
        : filesFromLegacy(message.id, images)) {
        const saved = assets.get(file);
        if (saved?.thread === thread.id) ids.push(saved.id);
        else {
          const id = await api.upload(compact(file));
          assets.set(file, { thread: thread.id, id });
          ids.push(id);
        }
      }
      messages.push({ ...message, assets: ids });
    }
    return { ...thread, messages };
  }

  // Keep the sidebar searchable without downloading every private image
  // in the account or tying access to chat text to Storage availability.
  function decode(thread: StoredThread): Thread {
    return {
      ...thread,
      messages: thread.messages.map(({ assets: ids, ...message }) =>
        ids.length
          ? { ...message, pendingAssets: { thread: thread.id, ids } }
          : message,
      ),
    };
  }
  async function openFiles() {
    const { threads, activeId } = store.getState();
    const thread = threads.find((t) => t.id === activeId);
    if (!thread?.messages.some((m) => m.pendingAssets)) return;
    const messages: ChatMessage[] = [];
    for (const original of thread.messages) {
      const { pendingAssets, ...message } = original;
      if (!pendingAssets) {
        messages.push(original);
        continue;
      }
      const files: Attachment[] = [];
      for (const id of pendingAssets.ids) {
        if (!alive() || store.getState().activeId !== activeId) return;
        const file = expand(await api.download(id));
        assets.set(file, { id, thread: thread.id });
        files.push(file);
      }
      messages.push({ ...message, files, images: photoUrls(files) });
    }
    const item = known.get(thread.id);
    const current = store.getState();
    if (
      !alive() ||
      item?.thread !== thread ||
      !current.threads.includes(thread)
    )
      return;
    const loaded = { ...thread, messages };
    item.thread = loaded;
    store.setState({
      threads: current.threads.map((t) => (t === thread ? loaded : t)),
    });
  }

  // Imports only create new IDs. Existing revisions, even cleared memory
  // or deleted conversations, win over every legacy browser snapshot.
  async function migrate(state: HistoryState) {
    const remote = await api.list();
    const seen = new Set(remote.threads.map((t) => t.id));
    for (const thread of state.threads) {
      if (!alive()) throw new Error("Import interrupted");
      if (!seen.has(thread.id) && thread.messages.length) {
        await api.save(await encode(thread), 0);
        seen.add(thread.id);
      }
    }
    if (!alive()) throw new Error("Import interrupted");
    if (!remote.memory && !memoryIsEmpty(state.memory))
      await api.memory(state.memory, 0);
  }

  function dirty() {
    const state = store.getState();
    const live = new Set(state.threads.map((t) => t.id));
    return (
      memory !== state.memory ||
      state.threads.some((t) => known.get(t.id)?.thread !== t) ||
      Array.from(known).some(([id, value]) => value.thread && !live.has(id))
    );
  }
  async function flush() {
    const snapshot = store.getState();
    if (memory !== snapshot.memory) {
      memoryRevision = await api.memory(snapshot.memory, memoryRevision);
      memory = snapshot.memory;
    }
    for (const [id, item] of known) {
      if (!alive()) return;
      if (item.thread && !snapshot.threads.some((t) => t.id === id)) {
        known.set(id, { revision: await api.remove(id, item.revision) });
      }
    }
    for (const thread of snapshot.threads) {
      if (!alive()) return;
      const item = known.get(thread.id);
      if (item?.thread === thread) continue;
      const body = await encode(thread);
      if (!alive()) return;
      submitted.set(thread, body);
      const revision = await api.save(body, item?.revision ?? 0);
      submitted.delete(thread);
      known.set(thread.id, { revision, thread });
      if (
        thread.messages.some(
          (m) => m.pendingAssets && m.pendingAssets.thread !== thread.id,
        )
      ) {
        const copy = decode(body);
        known.set(thread.id, { revision, thread: copy });
        if (alive())
          store.setState({
            threads: store
              .getState()
              .threads.map((t) => (t === thread ? copy : t)),
          });
      }
    }
  }

  async function pull(initial = false) {
    const listing = await api.list();
    if (!alive() || !canRefresh()) return;
    if (initial || (listing.memory?.revision ?? 0) > memoryRevision) {
      const conflict = !initial && store.getState().memory !== memory;
      memory = listing.memory?.profile ?? EMPTY_MEMORY;
      memoryRevision = listing.memory?.revision ?? 0;
      store.setState({ memory });
      if (conflict)
        notice(
          "Saved facts changed on another device. Review the latest version in Memory vault.",
        );
    }
    for (const { id, revision, deleted } of listing.threads) {
      const before = known.get(id);
      if (!alive()) return;
      if (before && before.revision >= revision) continue;
      const row = deleted ? null : await api.read(id);
      const thread = row ? decode(row.thread) : undefined;
      if (!alive() || !canRefresh()) return;
      const state = store.getState();
      const local = state.threads.find((t) => t.id === id);
      const rest = state.threads.filter((t) => t.id !== id);
      let activeId = state.activeId;
      if (!thread) {
        if (activeId === id) activeId = null;
        if (local && local !== before?.thread)
          notice("This chat was deleted on another device.");
      } else {
        if (
          local &&
          local !== before?.thread &&
          comparable(submitted.get(local)) !== comparable(row?.thread)
        ) {
          // Two simultaneous revisions: preserve both without overwriting the other device.
          const copy = {
            ...local,
            id: crypto.randomUUID(),
            title: local.title.slice(0, 60) + " (copy)",
          };
          rest.unshift(copy);
          if (activeId === id) activeId = copy.id;
          notice(
            "Another device edited this chat. Your changes are saved in a separate copy.",
          );
        } else if (!local && before?.thread) {
          notice(
            "This chat changed elsewhere. Review it before deleting it again.",
          );
        }
        rest.push(thread);
      }
      known.set(id, { thread, revision: row?.revision ?? revision });
      store.setState({ threads: rest, activeId });
    }
  }
  async function sync(refresh = false) {
    try {
      await flush();
      if (refresh && canRefresh()) await pull();
    } catch (error) {
      if (!(error instanceof HistoryConflict)) throw error;
      if (!canRefresh()) return;
      await pull();
    }
    if (alive() && dirty()) await flush();
    if (alive()) await openFiles();
  }
  return { migrate, pull, dirty, sync };
}
