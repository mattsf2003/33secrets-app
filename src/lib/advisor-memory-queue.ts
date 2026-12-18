import { z } from "zod";
import type { ChatMessage, Thread } from "./store";

// Short acknowledgements and follow-up commands rarely contain facts. Let
// concise introductions, corrections and preferences through without requiring
// the user to explicitly ask for memory.
const shortFact = [
  /^(?:remember\s+|call me\s+|(?:my|her) (?:name|age|height|job|city|dog|cat|faith)\b)/i,
  /^(?:i|she) (?:lives?|works?|have|has|got|loves?|prefers?|likes?|owns?|moved|grew up|was born|hates?)\s+/i,
  /^(?:i(?:['’]m| am)|she(?:['’]s| is))\s+(?:\d|from\b|in\b|an?\s|single|married|divorced|widowed|separated|dating|catholic|christian|jewish|muslim|religious|vegan)/i,
  /^(?:i['’]ve got|she['’]s got|i go by|i['’]m called|she goes by)\s+/i,
  /^(?:[Ii]['’]m|[Ii] am|[Ss]he['’]s|[Ss]he is)\s+\p{Lu}[\p{L}'’-]+[.!]?$/u,
  /^\d{1,3}\s*(?:['’′]|cm\b|ft\b|years? old\b|kids?\b)/i,
];

export function needsMemory(text: string, prior?: ChatMessage, answer?: ChatMessage) {
  const trimmed = text.trim();
  if (trimmed.length < 24 && !shortFact.some(pattern => pattern.test(trimmed))) return false;
  // Retry This Message also uses "revise", even if no answer has succeeded yet.
  return prior?.content !== text || answer?.role !== "assistant" || !!answer.error;
}

// Persist references only. A deleted, edited, failed or missing turn is no
// longer a source of facts. Shorter/Longer leave the original question intact.
const pendingJob = z.strictObject({
  threadId: z.string().min(1),
  messageId: z.string().min(1),
  createdAt: z.number(),
  attempts: z.int().min(0).max(2),
});
const snapshot = z.strictObject({ queue: z.array(pendingJob), blockedUntil: z.int().nonnegative() });
type Pending = z.infer<typeof pendingJob>;
type Job = Omit<Pending, "attempts">;
type Extract = (job: Job, valid: () => boolean) => Promise<number | undefined>;
type QueueStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function memorySource(threads: Thread[], job: Job) {
  const messages = threads.find(thread => thread.id === job.threadId)?.messages;
  if (!messages) return;
  const index = messages.findIndex(message => message.id === job.messageId);
  const user = messages[index];
  const answer = messages[index + 1];
  if (user?.role === "user" && user.createdAt === job.createdAt &&
      answer?.role === "assistant" && !answer.error && answer.content) return user.content;
}

// Serialize updates in this tab. The retry budget includes any interrupted
// attempt, so refreshing repeatedly cannot generate unlimited requests.
export function createMemoryQueue(extract: Extract, scope?: string, storage = (): QueueStorage => sessionStorage) {
  const key = scope && scope + "-pending-memory";
  let queue: Pending[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let paused = false;
  let blockedUntil = 0;
  let generation = 0;
  let stopped = false;

  function save() {
    if (!key || stopped) return;
    try {
      if (queue.length || blockedUntil > Date.now()) storage().setItem(key, JSON.stringify({ queue, blockedUntil }));
      else storage().removeItem(key);
    } catch {
      // Keep working in memory if private browsing or storage quotas prevent saving.
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (stopped || busy || paused || !queue.length) return;
    const wait = Math.max(0, blockedUntil - Date.now()) + 1500;
    timer = setTimeout(run, Math.min(wait, 2_147_483_647));
  }

  async function run() {
    if (Date.now() < blockedUntil) return schedule();
    const job = queue[0];
    if (!job || stopped || paused || busy) return;
    const version = generation;
    const valid = () => version === generation && queue[0] === job;
    busy = true;
    job.attempts++;
    save();
    let delay: number | undefined;
    try {
      delay = await extract(job, valid);
    } catch {
      // A transport failure can happen before a server response is available.
      console.warn("advisor memory", { outcome: "transport-error" });
      delay = 5;
    } finally {
      if (valid()) {
        if (delay) {
          blockedUntil = Math.max(blockedUntil, Date.now() + delay * 1000);
          console.warn("advisor memory", { outcome: job.attempts < 2 ? "retry-scheduled" : "retry-exhausted" });
        }
        if (!delay || job.attempts >= 2) queue.shift();
        save();
      }
      busy = false;
      schedule();
    }
  }

  return {
    resume() {
      stopped = false;
      if (key) {
        try {
          const raw = storage().getItem(key);
          if (raw) {
            const saved = snapshot.parse(JSON.parse(raw));
            queue = saved.queue.filter(job => job.attempts < 2);
            blockedUntil = Math.max(blockedUntil, saved.blockedUntil);
            save();
          }
        } catch {
          // A corrupt checkpoint must not prevent new jobs or block chat.
          save();
        }
      }
      schedule();
    },
    stop() {
      stopped = true;
      generation++;
      clearTimeout(timer);
    },
    add({ threadId, messageId, createdAt }: Job) {
      if (stopped) return;
      queue = queue.filter(item => item.messageId !== messageId || item.threadId !== threadId);
      queue.push({ threadId, messageId, createdAt, attempts: 0 });
      save();
      schedule();
    },
    pause(value: boolean, until = 0) {
      paused = value;
      blockedUntil = Math.max(blockedUntil, until);
      schedule();
    },
    clear() {
      generation++;
      queue = [];
      clearTimeout(timer);
      save();
    },
  };
}
