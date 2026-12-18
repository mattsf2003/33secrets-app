import type { ChatMessage } from "./store";

export function needsMemory(text: string, prior?: ChatMessage, answer?: ChatMessage) {
  if (text.trim().length < 24) return false;
  // Retry This Message also uses "revise", even if no answer has succeeded yet.
  return prior?.content !== text || answer?.role !== "assistant" || !!answer.error;
}

type Job = { threadId: string; messageId: string; text: string };
type Extract = (job: Job, valid: () => boolean) => Promise<number | undefined>;

// Serialize updates in this tab so each extraction starts with the latest vault.
// Give manual chat retries first chance when a cooldown ends.
export function createMemoryQueue(extract: Extract) {
  let queue: (Job & { retried: boolean })[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false;
  let paused = false;
  let blockedUntil = 0;
  let generation = 0;

  function schedule() {
    clearTimeout(timer);
    if (busy || paused || !queue.length) return;
    const wait = Math.max(0, blockedUntil - Date.now()) + 1500;
    timer = setTimeout(run, Math.min(wait, 2_147_483_647));
  }

  async function run() {
    if (Date.now() < blockedUntil) return schedule();
    const job = queue.shift();
    if (!job) return;
    const version = generation;
    busy = true;
    try {
      const delay = await extract(job, () => version === generation);
      if (delay && version === generation) {
        blockedUntil = Math.max(blockedUntil, Date.now() + delay * 1000);
        if (!job.retried) queue.unshift({ ...job, retried: true });
      }
    } catch {
      // Optional work must never turn a delivered answer into an error.
    } finally {
      busy = false;
      schedule();
    }
  }

  return {
    add(job: Job) {
      queue = queue.filter((item) => item.messageId !== job.messageId);
      queue.push({ ...job, retried: false });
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
    },
  };
}
