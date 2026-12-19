import type { Attachment } from "./attachments";
import type { MemoryProfile } from "./memory";
import type { ChatMessage, Thread } from "./store";

export type StoredMessage = Omit<
  ChatMessage,
  "images" | "files" | "pendingAssets"
> & {
  assets: string[];
};
export type StoredThread = Omit<Thread, "messages"> & {
  messages: StoredMessage[];
};
export type Version = { id: string; revision: number; deleted: boolean };
export type Manifest = {
  threads: Version[];
  memory: { revision: number; profile: MemoryProfile } | null;
};
export type HistoryApi = {
  list(): Promise<Manifest>;
  read(id: string): Promise<{ thread: StoredThread; revision: number }>;
  download(id: string): Promise<Attachment>;
  upload(file: Attachment): Promise<string>;
  save(thread: StoredThread, revision: number): Promise<number>;
  remove(id: string, revision: number): Promise<number>;
  memory(profile: MemoryProfile, revision: number): Promise<number>;
};
export class HistoryConflict extends Error {}
export class HistorySessionChanged extends Error {}

export function historyApi(account: string): HistoryApi {
  async function send<T>(data: object): Promise<T> {
    const response = await fetch("/api/history", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "X-Advisor-Account": account,
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(30000),
    });
    if (response.status === 401) throw new HistorySessionChanged();
    if (response.status === 409) throw new HistoryConflict();
    if (!response.ok) throw new Error("History unavailable");
    return response.json();
  }
  return {
    list: () => send({ action: "list" }),
    read: (id) => send({ action: "read", id }),
    download: (id) => send({ action: "download", id }),
    upload: (file) => send({ action: "upload", file }),
    save: (thread, revision) => send({ action: "save", thread, revision }),
    remove: (id, revision) => send({ action: "remove", id, revision }),
    memory: (profile, revision) =>
      send({ action: "memory", profile, revision }),
  };
}
