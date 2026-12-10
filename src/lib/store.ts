import type { Attachment } from "@/lib/attachments";
import { FREE_RESPONSE_CAP } from "@/lib/free-responses";
import { EMPTY_MEMORY, type MemoryProfile } from "@/lib/memory";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

export type EngineId = "grok" | "chatgpt" | "gemini";
export type PlanId = "none" | "monthly" | "annual";
export type LengthMode = "auto" | "shorter" | "longer";

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  attachmentName?: string;
  images?: string[];
  files?: Attachment[];
  feedback?: "up" | "down";
  error?: boolean;
};

export type Thread = {
  id: string;
  title: string;
  pinned: boolean;
  updatedAt: number;
  messages: ChatMessage[];
};

type Persisted = {
  threads: Thread[];
  activeId: string | null;
  engine: EngineId;
  memory: MemoryProfile;
  freeUsed: number;
  plan: PlanId;
  responsesSinceScripture: number;
  nextScriptureInterval: number;
};

type AdvisorState = Persisted & {
  setEngine: (engine: EngineId) => void;
  setMemory: (memory: MemoryProfile) => void;
  setPlan: (plan: PlanId) => void;
  noteSuccess: () => void;
  noteScripture: (allowed: boolean) => void;
  openThread: (id: string | null) => void;
  beginThread: (title: string) => string;
  appendMessage: (threadId: string, message: ChatMessage) => void;
  updateMessage: (threadId: string, messageId: string, patch: Partial<ChatMessage>) => void;
  replaceUserAndDropTail: (threadId: string, messageId: string, message: ChatMessage) => void;
  renameThread: (id: string, title: string) => void;
  togglePin: (id: string) => void;
  deleteThread: (id: string) => void;
};

export { FREE_RESPONSE_CAP };

export function rollScriptureInterval(): number {
  return 7 + Math.floor(Math.random() * 5);
}

export function asksAboutFaith(text: string): boolean {
  return /\b(god|faith|religion|religious|bible|biblical|scripture|proverbs|church|jesus|christ|prayer|pray|praying|douay|rheims|christian|christianity)\b/i.test(
    text,
  );
}

function sanitizeFiles(value: unknown): Attachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const files = value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as Partial<Attachment>;
    if (row.kind !== "image" && row.kind !== "doc" && row.kind !== "video") return [];
    if (typeof row.id !== "string" || typeof row.name !== "string") return [];
    const frames = Array.isArray(row.frames)
      ? row.frames.filter((frame) => typeof frame === "string" && frame.startsWith("data:image/")).slice(0, 8)
      : undefined;
    return [
      {
        id: row.id,
        name: row.name.slice(0, 180),
        kind: row.kind,
        preview: typeof row.preview === "string" && row.preview.startsWith("data:image/") ? row.preview : undefined,
        image: typeof row.image === "string" && row.image.startsWith("data:image/") ? row.image : undefined,
        text: typeof row.text === "string" ? row.text.slice(0, 20000) : undefined,
        frames: frames?.length ? frames : undefined,
        durationSec: typeof row.durationSec === "number" ? row.durationSec : undefined,
      },
    ];
  });
  return files.length ? files.slice(0, 10) : undefined;
}

function sanitizeMemory(value: unknown): MemoryProfile {
  const row = value && typeof value === "object" ? (value as Partial<MemoryProfile>) : {};
  const text = (field: unknown) => (typeof field === "string" ? field : "");
  const women = Array.isArray(row.women)
    ? row.women.flatMap((woman) => {
        if (!woman || typeof woman !== "object") return [];
        const note = woman as MemoryProfile["women"][number];
        if (typeof note.name !== "string" || !note.name.trim()) return [];
        return [
          {
            id: typeof note.id === "string" && note.id ? note.id : `w-${note.name.length}`,
            name: note.name,
            details: typeof note.details === "string" ? note.details : "",
          },
        ];
      })
    : [];
  return {
    name: text(row.name),
    age: text(row.age),
    location: text(row.location),
    faith: text(row.faith),
    career: text(row.career),
    pets: text(row.pets),
    notes: text(row.notes),
    women,
  };
}

function sanitizeThreads(value: unknown): Thread[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const thread = item as Partial<Thread>;
    if (typeof thread.id !== "string" || !thread.id) return [];
    const messages = Array.isArray(thread.messages)
      ? thread.messages.flatMap((message) => {
          if (!message || typeof message !== "object") return [];
          const row = message as Partial<ChatMessage>;
          if ((row.role !== "user" && row.role !== "assistant") || typeof row.content !== "string") return [];
          const images = Array.isArray(row.images)
            ? row.images.filter((item) => typeof item === "string" && item.startsWith("data:image/")).slice(0, 10)
            : [];
          const files = sanitizeFiles(row.files);
          return [
            {
              id: typeof row.id === "string" && row.id ? row.id : `m-${row.content.length}`,
              role: row.role,
              content: row.content,
              createdAt: typeof row.createdAt === "number" ? row.createdAt : Date.now(),
              attachmentName: typeof row.attachmentName === "string" ? row.attachmentName : undefined,
              images: images.length ? images : undefined,
              files,
              feedback: row.feedback === "up" || row.feedback === "down" ? row.feedback : undefined,
              error: row.error === true ? true : undefined,
            },
          ];
        })
      : [];
    return [
      {
        id: thread.id,
        title: typeof thread.title === "string" && thread.title.trim() ? thread.title : "Chat",
        pinned: thread.pinned === true,
        updatedAt: typeof thread.updatedAt === "number" ? thread.updatedAt : Date.now(),
        messages,
      },
    ];
  });
}

function slimForStorage(threads: Thread[]): Thread[] {
  const withoutFrames = threads.map((thread) => ({
    ...thread,
    messages: thread.messages.map((message) => ({
      ...message,
      files: message.files?.map((file) => ({ ...file, frames: undefined })),
    })),
  }));
  try {
    if (JSON.stringify(withoutFrames).length < 1_200_000) return withoutFrames;
  } catch {
    /* Fall through and keep the text. */
  }
  return withoutFrames.map((thread) => ({
    ...thread,
    messages: thread.messages.map((message) => ({
      ...message,
      images: undefined,
      files: message.files?.map((file) => ({
        id: file.id,
        name: file.name,
        kind: file.kind,
        text: file.text,
        durationSec: file.durationSec,
        frameTimes: file.frameTimes,
      })),
    })),
  }));
}

function sanitizePersisted(persisted: unknown): Partial<Persisted> {
  const row = persisted && typeof persisted === "object" ? (persisted as Partial<Persisted>) : {};
  const engine: EngineId = row.engine === "chatgpt" || row.engine === "gemini" ? row.engine : "grok";
  const plan: PlanId = row.plan === "monthly" || row.plan === "annual" ? row.plan : "none";
  return {
    threads: sanitizeThreads(row.threads),
    activeId: typeof row.activeId === "string" ? row.activeId : null,
    engine,
    memory: sanitizeMemory(row.memory),
    freeUsed: typeof row.freeUsed === "number" && row.freeUsed >= 0 ? row.freeUsed : 0,
    plan,
    responsesSinceScripture:
      typeof row.responsesSinceScripture === "number" && row.responsesSinceScripture >= 0
        ? Math.floor(row.responsesSinceScripture)
        : 0,
    nextScriptureInterval:
      typeof row.nextScriptureInterval === "number" &&
      row.nextScriptureInterval >= 7 &&
      row.nextScriptureInterval <= 11
        ? Math.floor(row.nextScriptureInterval)
        : rollScriptureInterval(),
  };
}

function storage() {
  const memory = new Map<string, string>();
  const fallback = {
    getItem: (name: string) => memory.get(name) ?? null,
    setItem: (name: string, value: string) => {
      memory.set(name, value);
    },
    removeItem: (name: string) => {
      memory.delete(name);
    },
  };
  if (typeof window === "undefined") return fallback;
  return {
    getItem: (name: string) => {
      try {
        return window.localStorage.getItem(name);
      } catch {
        return fallback.getItem(name);
      }
    },
    setItem: (name: string, value: string) => {
      try {
        window.localStorage.setItem(name, value);
      } catch {
        fallback.setItem(name, value);
      }
    },
    removeItem: (name: string) => {
      try {
        window.localStorage.removeItem(name);
      } catch {
        fallback.removeItem(name);
      }
    },
  };
}

export const useAdvisor = create<AdvisorState>()(
  persist(
    (set) => ({
      threads: [],
      activeId: null,
      engine: "grok",
      memory: EMPTY_MEMORY,
      freeUsed: 0,
      plan: "none",
      responsesSinceScripture: 0,
      nextScriptureInterval: rollScriptureInterval(),
      setEngine: (engine) => set({ engine }),
      setMemory: (memory) => set({ memory }),
      setPlan: (plan) => set({ plan }),
      noteSuccess: () => set((state) => ({ freeUsed: state.freeUsed + 1 })),
      noteScripture: (allowed) =>
        set((state) =>
          allowed
            ? { responsesSinceScripture: 0, nextScriptureInterval: rollScriptureInterval() }
            : { responsesSinceScripture: state.responsesSinceScripture + 1 },
        ),
      openThread: (id) => set({ activeId: id }),
      beginThread: (title) => {
        const id = crypto.randomUUID();
        const thread: Thread = {
          id,
          title: title.slice(0, 72) || "New chat",
          pinned: false,
          updatedAt: Date.now(),
          messages: [],
        };
        set((state) => ({ threads: [thread, ...(Array.isArray(state.threads) ? state.threads : [])], activeId: id }));
        return id;
      },
      appendMessage: (threadId, message) =>
        set((state) => ({
          threads: (Array.isArray(state.threads) ? state.threads : []).map((thread) =>
            thread.id === threadId
              ? {
                  ...thread,
                  updatedAt: Date.now(),
                  messages: [...(Array.isArray(thread.messages) ? thread.messages : []), message],
                }
              : thread,
          ),
        })),
      updateMessage: (threadId, messageId, patch) =>
        set((state) => ({
          threads: state.threads.map((thread) =>
            thread.id === threadId
              ? {
                  ...thread,
                  updatedAt: Date.now(),
                  messages: thread.messages.map((message) =>
                    message.id === messageId ? { ...message, ...patch } : message,
                  ),
                }
              : thread,
          ),
        })),
      replaceUserAndDropTail: (threadId, messageId, message) =>
        set((state) => ({
          threads: state.threads.map((thread) => {
            if (thread.id !== threadId) return thread;
            const index = thread.messages.findIndex((item) => item.id === messageId);
            if (index < 0) return thread;
            return { ...thread, updatedAt: Date.now(), messages: [...thread.messages.slice(0, index), message] };
          }),
        })),
      renameThread: (id, title) =>
        set((state) => ({
          threads: state.threads.map((thread) =>
            thread.id === id ? { ...thread, title: title.slice(0, 72) || thread.title } : thread,
          ),
        })),
      togglePin: (id) =>
        set((state) => ({
          threads: state.threads.map((thread) =>
            thread.id === id ? { ...thread, pinned: !thread.pinned } : thread,
          ),
        })),
      deleteThread: (id) =>
        set((state) => ({
          threads: state.threads.filter((thread) => thread.id !== id),
          activeId: state.activeId === id ? null : state.activeId,
        })),
    }),
    {
      name: "33secrets-ai",
      storage: createJSONStorage(storage),
      skipHydration: true,
      merge: (persisted, current) => {
        const saved = sanitizePersisted(persisted);
        const liveThreads = Array.isArray(current.threads) ? current.threads : [];
        const savedThreads = saved.threads ?? [];
        if (!liveThreads.length) return { ...current, ...saved };
        const savedIds = new Set(savedThreads.map((thread) => thread.id));
        const merged = savedThreads.map((savedThread) => {
          const live = liveThreads.find((thread) => thread.id === savedThread.id);
          if (!live) return savedThread;
          const liveNewer = (live.updatedAt ?? 0) >= (savedThread.updatedAt ?? 0);
          const liveLonger = live.messages.length >= savedThread.messages.length;
          return liveNewer || liveLonger ? live : savedThread;
        });
        for (const live of liveThreads) {
          if (!savedIds.has(live.id)) merged.unshift(live);
        }
        const activeId =
          liveThreads.some((thread) => thread.id === current.activeId) ? current.activeId : (saved.activeId ?? current.activeId);
        return { ...current, ...saved, threads: merged, activeId };
      },
      partialize: (state) => ({
        threads: slimForStorage(
          sanitizeThreads(state.threads)
            .map((thread) => ({
              ...thread,
              messages: thread.messages.filter((message) => message.content.trim().length > 0),
            }))
            .filter((thread) => thread.messages.length > 0),
        ),
        activeId: state.activeId,
        engine: state.engine,
        memory: sanitizeMemory(state.memory),
        freeUsed: state.freeUsed,
        plan: state.plan,
        responsesSinceScripture: state.responsesSinceScripture,
        nextScriptureInterval: state.nextScriptureInterval,
      }),
    },
  ),
);

export function canAsk(plan: PlanId, freeUsed: number): boolean {
  return plan !== "none" || freeUsed < FREE_RESPONSE_CAP;
}
