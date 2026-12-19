import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { UserButton } from "@/lib/auth/gates";
import { useCurrentUser } from "@/lib/auth/use-current-user";
import { authEnabled } from "@/lib/auth/client";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  ArrowUp,
  Brain,
  Check,
  Camera,
  Copy,
  Download,
  FileText,
  Image as ImageIcon,
  ImagePlus,
  Menu,
  Mic,
  Pencil,
  Pin,
  PinOff,
  Search,
  Square,
  ThumbsDown,
  ThumbsUp,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import { askAdvisor, extractMemory, packAdvisorMessages, speakReply, transcribeAudio } from "@/lib/advisor-api";
import {
  MAX_ATTACHMENTS,
  attachmentLabel,
  composeModelText,
  filesFromLegacy,
  formatDuration,
  ingestFiles,
  photoUrls,
  visionUrls,
  type Attachment,
} from "@/lib/attachments";
import { MembershipPlans } from "@/components/plan-options";
import { BillingPortal } from "@/components/billing-portal";
import { ListeningBar } from "@/components/listening-bar";
import { cn } from "@/lib/cn";
import { memoryForPrompt, mergeMemory, EMPTY_MEMORY, type MemoryProfile } from "@/lib/memory";
import { maskOnBoundary, maskProfanity } from "@/lib/profanity";
import { readAloud, stopReading } from "@/lib/readAloud";
import { trialLabel } from "@/lib/free-responses";
import { createMemoryQueue, memorySource, needsMemory } from "@/lib/advisor-memory-queue";
import { revisionTarget, type RevisionMode } from "@/lib/advisor-revision";
import { capacityError } from "@/lib/advisor-capacity";
import { useAdvisorCooldown } from "@/lib/use-advisor-cooldown";
import { useTrialLimit } from "@/lib/use-trial-limit";
import { useVoiceCapture } from "@/lib/voiceCapture";
import {
  asksAboutFaith,
  useAdvisor,
  type ChatMessage,
  type LengthMode,
  type Thread,
} from "@/lib/store";

const EMPTY_THREADS: Thread[] = [];
const transferredTrialMessage = "Sign in to access your remaining free responses.";
function lastPromptKey() {
  return useAdvisor.persist.getOptions().name + "-last-prompt";
}

function rememberPrompt(threadId: string, message: ChatMessage) {
  if (useAdvisor.persist.getOptions().name !== "33secrets-ai") return;
  try {
    sessionStorage.setItem(
      lastPromptKey(),
      JSON.stringify({ threadId, messageId: message.id, text: message.content }),
    );
  } catch {
    /* The bubble still holds the prompt. */
  }
}

function ensureUserMessage(threadId: string, message: ChatMessage) {
  const state = useAdvisor.getState();
  const thread = (Array.isArray(state.threads) ? state.threads : []).find((item) => item.id === threadId);
  if (!thread) return;
  if (thread.messages.some((item) => item.id === message.id)) return;
  state.appendMessage(threadId, message);
}

const DOC_ACCEPT =
  ".pdf,.doc,.docx,.txt,.md,.csv,.rtf,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain";

function inline(line: string, keyPrefix = "l") {
  const nodes: ReactNode[] = [];
  const pattern = /(\*\*[^*\n]+?\*\*|\*[^*\n]+?\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(line))) {
    if (match.index > last) {
      nodes.push(<span key={`${keyPrefix}-t${index}`}>{line.slice(last, match.index)}</span>);
    }
    const token = match[0];
    if (token.startsWith("**")) {
      nodes.push(
        <strong key={`${keyPrefix}-b${index}`} className="font-semibold">
          {token.slice(2, -2)}
        </strong>,
      );
    } else {
      nodes.push(
        <em key={`${keyPrefix}-i${index}`} className="italic">
          {token.slice(1, -1)}
        </em>,
      );
    }
    last = match.index + token.length;
    index += 1;
  }
  if (last < line.length) nodes.push(<span key={`${keyPrefix}-t${index}`}>{line.slice(last)}</span>);
  if (!nodes.length) nodes.push(<span key={`${keyPrefix}-t0`}>{line}</span>);
  return nodes;
}

function RichText({ text }: { text: string }) {
  const lines = maskProfanity(text).replace(/\r\n/g, "\n").split("\n");
  const nodes: ReactNode[] = [];
  let index = 0;
  let key = 0;
  const isHeading = (line: string) => /^#{1,6}\s+\S/.test(line.trim());
  const isBullet = (line: string) => /^[-*•]\s+\S/.test(line.trim());
  const orderedMatch = (line: string) => line.trim().match(/^(\d+)\.\s+(\S.*)$/);

  while (index < lines.length) {
    const trimmed = lines[index]?.trim() ?? "";
    if (!trimmed) {
      index += 1;
      continue;
    }
    const heading = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (heading) {
      nodes.push(
        <h3 key={key} className="pt-1 text-[1.05rem] leading-snug font-semibold text-white">
          {inline(heading[1])}
        </h3>,
      );
      key += 1;
      index += 1;
      continue;
    }
    if (orderedMatch(lines[index] ?? "")) {
      const items: { num: number; blocks: string[][] }[] = [];
      while (index < lines.length && orderedMatch(lines[index] ?? "")) {
        const row = orderedMatch(lines[index] ?? "");
        if (!row) break;
        const blocks: string[][] = [[row[2]]];
        index += 1;
        while (index < lines.length) {
          while (index < lines.length && !lines[index].trim()) index += 1;
          if (index >= lines.length) break;
          if (orderedMatch(lines[index]) || isHeading(lines[index]) || isBullet(lines[index])) break;
          const paragraph: string[] = [];
          while (
            index < lines.length &&
            lines[index].trim() &&
            !orderedMatch(lines[index]) &&
            !isHeading(lines[index]) &&
            !isBullet(lines[index])
          ) {
            paragraph.push(lines[index].trim());
            index += 1;
          }
          if (paragraph.length) blocks.push(paragraph);
        }
        items.push({ num: Number(row[1]), blocks });
      }
      nodes.push(
        <ol key={key} className="list-decimal space-y-3 pl-5" start={items[0]?.num ?? 1}>
          {items.map((item, itemIndex) => (
            <li key={`${item.num}-${itemIndex}`} value={item.num} className="space-y-2">
              {item.blocks.map((paragraph, paragraphIndex) => (
                <p key={paragraphIndex}>
                  {paragraph.map((line, lineIndex) => (
                    <span key={lineIndex}>
                      {lineIndex > 0 && <br />}
                      {inline(line)}
                    </span>
                  ))}
                </p>
              ))}
            </li>
          ))}
        </ol>,
      );
      key += 1;
      continue;
    }
    if (isBullet(trimmed)) {
      const items: string[] = [];
      while (index < lines.length && isBullet(lines[index] ?? "")) {
        items.push(lines[index].trim().replace(/^[-*•]\s+/, ""));
        index += 1;
      }
      nodes.push(
        <ul key={key} className="list-disc space-y-1 pl-5">
          {items.map((item, itemIndex) => (
            <li key={itemIndex}>{inline(item)}</li>
          ))}
        </ul>,
      );
      key += 1;
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && lines[index].trim() && !isHeading(lines[index]) && !isBullet(lines[index]) && !orderedMatch(lines[index])) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    nodes.push(
      <p key={key}>
        {paragraph.map((line, lineIndex) => (
          <span key={lineIndex}>
            {lineIndex > 0 && <br />}
            {inline(line)}
          </span>
        ))}
      </p>,
    );
    key += 1;
  }
  return <div className="chat-copy space-y-3 text-base text-pretty">{nodes}</div>;
}

function Emblem() {
  return <img src="/emblem-gloss.jpg" alt="" className="home-emblem" />;
}

function AttachmentStrip({
  items,
  onRemove,
  onPreview,
  notice,
}: {
  items: Attachment[];
  onRemove?: (id: string) => void;
  onPreview?: (src: string) => void;
  notice?: string;
}) {
  if (!items.length && !notice) return null;
  const full = items.length >= MAX_ATTACHMENTS;
  return (
    <div className={onRemove ? "mx-auto mb-2 max-w-3xl" : "mb-2"}>
      {onRemove && (
        <p className="preview-count mb-1 text-xs">
          {full ? "10/10 max" : `${items.length}/10`}
        </p>
      )}
      {notice && <p className="mb-1 text-xs text-[#E8C66A]">{notice}</p>}
      <div className="scroll-thin flex gap-2 overflow-x-auto pb-1">
        {items.map((item) => {
          const src = item.preview || item.image || "";
          const canPreview = item.kind !== "doc" && !!src && !!onPreview;
          return (
            <div key={item.id} className="relative shrink-0">
              {item.kind === "doc" ? (
                <div className="flex h-16 w-36 items-center rounded-lg border border-gold/50 bg-surface px-2 text-xs text-white">
                  <span className="line-clamp-3">{item.name}</span>
                </div>
              ) : canPreview ? (
                <button
                  type="button"
                  aria-label={`View ${item.name}`}
                  className="block"
                  onClick={() => onPreview(src)}
                >
                  <img src={src} alt="" className="size-16 rounded-lg border border-gold/50 object-cover" />
                </button>
              ) : (
                <img src={src} alt="" className="size-16 rounded-lg border border-gold/50 object-cover" />
              )}
              {item.kind === "video" && (
                <span className="pointer-events-none absolute bottom-1 left-1 rounded bg-black/70 px-1 text-[10px] text-white">
                  {formatDuration(item.durationSec)}
                </span>
              )}
              {onRemove && (
                <button
                  type="button"
                  aria-label={`Remove ${item.name}`}
                  className="absolute -top-1 -right-1 flex size-6 items-center justify-center rounded-full border border-gold/60 bg-canvas text-white"
                  onClick={(event) => {
                    event.stopPropagation();
                    event.preventDefault();
                    onRemove(item.id);
                  }}
                >
                  <X className="size-3" />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function PhotoLightbox({ src, onClose }: { src: string; onClose: () => void }) {
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/92 p-4" onClick={onClose}>
      <button
        type="button"
        aria-label="Close"
        className="absolute top-4 right-4 flex size-11 items-center justify-center text-white"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      >
        <X className="size-6" />
      </button>
      <img
        src={src}
        alt=""
        className="max-h-[85dvh] max-w-full object-contain"
        onClick={(event) => event.stopPropagation()}
      />
    </div>
  );
}

export function AdvisorApp({ retrySync, pauseRefresh }: { retrySync?: () => void; pauseRefresh?: { current: boolean } } = {}) {
  const currentUser = useCurrentUser();
  const threads = useAdvisor((state) => (Array.isArray(state.threads) ? state.threads : EMPTY_THREADS));
  const activeId = useAdvisor((state) => state.activeId ?? null);
  const memory = useAdvisor((state) => state.memory ?? EMPTY_MEMORY);

  const ask = useServerFn(askAdvisor);
  const extract = useServerFn(extractMemory);
  const speak = useServerFn(speakReply);
  const transcribe = useServerFn(transcribeAudio);

  const [railOpen, setRailOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [editing, setEditing] = useState<{ id: string; text: string; files: Attachment[] } | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [paywallOpen, setPaywallOpen] = useState(false);
  const [returnPlan, setReturnPlan] = useState<"monthly" | "annual">("annual");
  useEffect(() => {
    const hash = window.location.hash;
    if (hash !== "#plans-monthly" && hash !== "#plans-annual") return;
    setReturnPlan(hash === "#plans-monthly" ? "monthly" : "annual");
    setPaywallOpen(true);
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  }, []);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [resizingId, setResizingId] = useState<string | null>(null);
  const showPendingAtEnd = pending && !resizingId;
  const cooldown = useAdvisorCooldown();
  const chatDisabled = pending || cooldown.seconds > 0;
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [holdId, setHoldId] = useState<string | null>(null);
  const [holdPos, setHoldPos] = useState({ top: 12, right: 12 });
  const [attachOpen, setAttachOpen] = useState(false);
  const [attachPos, setAttachPos] = useState({ left: 12, bottom: 88 });
  const [photoPreview, setPhotoPreview] = useState<string | null>(null);
  const interacting = pending || !!editing || memoryOpen || renameOpen || deleteOpen || !!photoPreview;
  useEffect(() => {
    if (!pauseRefresh) return;
    pauseRefresh.current = interacting;
    return () => { pauseRefresh.current = false; };
  }, [interacting, pauseRefresh]);
  const [limitNote, setLimitNote] = useState("");

  const cameraRef = useRef<HTMLInputElement>(null);
  const photosRef = useRef<HTMLInputElement>(null);
  const docsRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef(0);
  const draftRef = useRef("");
  const fileTarget = useRef<"composer" | "edit">("composer");
  const holdTimer = useRef(0);
  const holdMenuRef = useRef<HTMLDivElement>(null);
  const writeVoice = useCallback((full: string) => {
    const next = maskProfanity(full);
    draftRef.current = next;
    setDraft(next);
    const el = boxRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, []);
  // Keep an unsent prompt in this tab only, scoped like the conversation.
  // A guest draft must never follow someone into a different account.
  const checkoutDraft = useAdvisor.persist.getOptions().name + "-checkout-draft";
  function saveCheckoutDraft() {
    try {
      sessionStorage.setItem(checkoutDraft, JSON.stringify({activeId, text: draftRef.current, attachments}));
    } catch {
      try {
        sessionStorage.setItem(checkoutDraft, JSON.stringify({activeId, text: draftRef.current}));
      } catch { /* Browser storage may be disabled. */ }
    }
  }
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(checkoutDraft);
      if (!raw) return;
      sessionStorage.removeItem(checkoutDraft);
      const saved = JSON.parse(raw);
      if (saved.activeId !== activeId || typeof saved.text !== "string") return;
      draftRef.current = saved.text;
      setDraft(saved.text);
      if (Array.isArray(saved.attachments)) setAttachments(saved.attachments);
    } catch { /* Ignore invalid or unavailable browser storage. */ }
  }, [checkoutDraft, activeId]);
  const readVoice = useCallback(() => draftRef.current, []);
  const voice = useVoiceCapture(writeVoice, readVoice, (audioBase64) => transcribe({ data: { audioBase64 } }));

  const active = threads.find((thread) => thread.id === activeId) ?? null;
  const { trial, failed: trialError, refresh: refreshTrial, afterReply } = useTrialLimit();
  const unlimited = trial?.access === "admin" ? "Administrator · Unlimited" :
    trial?.access === "paid" ? "Member · Unlimited" : null;
  const checkingTrial = useRef(false);
  const showEmblem = !active && draft.trim().length === 0 && attachments.length === 0 && !editing;

  useEffect(() => {
    const ping = () => {
      void fetch("/api/health").catch(() => undefined);
    };
    const timer = window.setInterval(ping, 55_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (window.innerWidth >= 768) setRailOpen(true);
    if (useAdvisor.persist.getOptions().name !== "33secrets-ai") return;
    const timer = window.setTimeout(() => {
      try {
        const raw = sessionStorage.getItem(lastPromptKey());
        if (!raw) return;
        const saved = JSON.parse(raw) as { threadId?: string; messageId?: string; text?: string };
        if (!saved.threadId || !saved.messageId || !saved.text) return;
        ensureUserMessage(saved.threadId, {
          id: saved.messageId,
          role: "user",
          content: saved.text,
          createdAt: Date.now(),
        });
      } catch {
        /* A blocked session store just leaves the thread as it is. */
      }
    }, 600);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [activeId, active?.messages?.length, showPendingAtEnd]);

  useEffect(() => {
    return () => {
      stopReading();
      window.clearTimeout(holdTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!holdId) return;
    const close = (event: PointerEvent) => {
      const menu = holdMenuRef.current;
      if (menu && event.target instanceof Node && menu.contains(event.target)) return;
      setHoldId(null);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [holdId]);

  const [memoryQueue] = useState(() => {
    // Home mounts the advisor only after hydrating this guest or account.
    const scope = useAdvisor.persist.getOptions().name;
    return createMemoryQueue(async (job, valid) => {
      const currentText = () => useAdvisor.persist.getOptions().name === scope
        ? memorySource(useAdvisor.getState().threads, job)
        : undefined;
      const userText = currentText();
      if (!userText) return;
      const base = useAdvisor.getState().memory;
      const result = await extract({
        data: {
          memory: memoryForPrompt(base).slice(0, 8000),
          userText: userText.slice(0, 8000),
        },
      });
      if (!result.ok) return "retryAfterSeconds" in result ? result.retryAfterSeconds : undefined;
      if (!result.patch) return;
      if (valid() && currentText() === userText && useAdvisor.getState().memory === base) {
        useAdvisor.getState().setMemory(mergeMemory(base, result.patch));
      }
    }, scope);
  });
  useEffect(() => {
    memoryQueue.resume();
    return () => memoryQueue.stop();
  }, [memoryQueue]);
  useEffect(() => {
    memoryQueue.pause(pending, cooldown.until);
  }, [pending, cooldown.until, memoryQueue]);

  async function runAdvisor(options: {
    text: string;
    length: LengthMode;
    attachments?: Attachment[];
    mode: "new" | "revise";
    userMessageId?: string;
    answerId?: string;
  }) {
    const files = (options.attachments ?? []).slice(0, MAX_ATTACHMENTS);
    const clean = maskProfanity(options.text).trim();
    const display = clean || (files.length ? "Read these files and tell me what to do next." : "");
    if (!composeModelText(display, files)) return;
    if (checkingTrial.current || chatDisabled) return;
    // Keep the draft intact at the paywall. The server always checks again
    // under a database lock before contacting the Gateway.
    if (!trial || trialError || trial.access === "transferred" || (trial.access === "trial" && trial.remaining === 0)) {
      checkingTrial.current = true;
      const latest = await refreshTrial();
      checkingTrial.current = false;
      if (!latest) {
        toast("Couldn’t check your free responses. Try again.");
        return;
      }
      if (latest.access === "transferred") {
        toast(transferredTrialMessage, {
          action: { label: "Sign in", onClick: () => window.location.assign("/login") },
        });
        return;
      }
      if (latest.access === "trial" && latest.remaining === 0) {
        if (latest.pending) toast("A reply is already in progress. Please wait for it to finish.");
        else setPaywallOpen(true);
        return;
      }
    }
    const state = useAdvisor.getState();
    let threadId = state.activeId;
    const threadsNow = Array.isArray(state.threads) ? state.threads : [];
    const exists = threadsNow.some((thread) => thread.id === threadId);
    if (options.mode === "new" && (!threadId || !exists)) {
      threadId = state.beginThread((display || files[0]?.name || "New chat").slice(0, 72));
    }
    if (!threadId) return;

    const stored: ChatMessage = {
      id: options.mode === "revise" && options.userMessageId ? options.userMessageId : crypto.randomUUID(),
      role: "user",
      content: display,
      createdAt: Date.now(),
      images: photoUrls(files).length ? photoUrls(files) : undefined,
      files: files.length ? files : undefined,
      attachmentName: attachmentLabel(files),
    };
    const thread = useAdvisor.getState().threads.find((item) => item.id === threadId);
    if (!thread) return;
    const revising = options.mode === "revise";
    const index = revising ? thread.messages.findIndex(item => item.id === stored.id) : thread.messages.length;
    if (index < 0) return;
    if (revising && thread.messages[index].pendingAssets) {
      toast("Wait for the attachments to finish loading before retrying.");
      return;
    }
    const source = options.length === "auto" ? undefined : thread.messages[index + 1];
    if (options.length !== "auto") {
      if (!source || source.role !== "assistant" || source.error || source.id !== options.answerId ||
          !revisionTarget(source.content, options.length)) return;
      if (speakingId === source.id) {
        stopReading();
        setSpeakingId(null);
      }
    }
    // Keep the original reply until its replacement succeeds. A concurrent
    // paywall or failed edit must never delete an existing conversation.
    if (!revising) {
      useAdvisor.getState().appendMessage(threadId, stored);
      rememberPrompt(threadId, stored);
    }
    const history = [...thread.messages.slice(0,index),stored].map((message, index, all) => {
      const latestUser = index === all.length - 1 && message.role === "user";
      if (latestUser) {
        return {
          role: message.role,
          content: composeModelText(message.content, message.files ?? []),
          error: message.error,
        };
      }
      const text = message.content.replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+/gi, "").trim();
      const hadVisual =
        message.role === "user" &&
        ((message.images?.length ?? 0) > 0 ||
          (message.files ?? []).some((file) => file.kind === "image" || file.kind === "video"));
      return {
        role: message.role,
        content: hadVisual ? `${text}\n\n[A photo or clip was attached on that turn and is not re-sent.]`.trim() : text,
        error: message.error,
      };
    });
    const payload = packAdvisorMessages(history);
    const images = visionUrls(files);
    if (!payload.length) return;
    const faithAsk = asksAboutFaith(options.text);
    const scriptureState = useAdvisor.getState();
    const allowScripture =
      faithAsk || scriptureState.responsesSinceScripture >= scriptureState.nextScriptureInterval;

    if (!revising) {
      voice.dismissError();
      setDraft("");
      draftRef.current = "";
      setAttachments([]);
      if (boxRef.current) boxRef.current.style.height = "auto";
    }
    if (!source) setEditing(null);
    setResizingId(source?.id ?? null);
    setPending(true);
    setMenuOpen(false);
    const token = ++requestRef.current;

    const requestId = crypto.randomUUID();
    const askOnce = async () => {
      let timer = 0;
      try {
        return await Promise.race([
          ask({
            data: {
              requestId,
              engine: "grok",
              lengthModifier: options.length,
              previousAnswer: source?.content,
              memory: source ? "" : memoryForPrompt(useAdvisor.getState().memory).slice(0, 8000),
              messages: payload,
              imageDataUrls: images.length ? images : undefined,
              scripture: allowScripture ? "allow" : "forbid",
            },
          }),
          new Promise<never>((_, reject) => {
            timer = window.setTimeout(() => reject(new Error("timeout")), 90_000);
          }),
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (message === "timeout" || /timeout/i.test(message)) {
          return { ok: false as const, error: "The advisor timed out after 90 seconds. Try again. (Timeout)" };
        }
        if (/could not be sent|too large|payload/i.test(message)) {
          return { ok: false as const, error: "That message was too large to send. Trim it and try again. (Error 413)" };
        }
        const status =
          message.match(/\b([45]\d{2})\b/) ??
          (typeof error === "object" && error && "status" in error ? String((error as { status?: number }).status ?? "") : "").match(/\b([45]\d{2})\b/);
        if (status?.[1] === "429") return capacityError("gateway", 60);
        return {
          ok: false as const,
          error: `The advisor could not be reached. The server may be temporarily unreachable. (${status ? `Error ${status[1]}` : "Network"})`,
        };
      } finally {
        window.clearTimeout(timer);
      }
    };

    try {
      let result = await askOnce();
      for (let attempt = 0; !source && attempt < 2; attempt += 1) {
        if (token !== requestRef.current) return;
        if (result.ok || "reason" in result || !/unreachable|timed out|\(Timeout\)|\(Network\)|\(Server\)|Error 5\d\d/i.test(result.error)) break;
        await new Promise((resolve) => window.setTimeout(resolve, 2000));
        if (token !== requestRef.current) return;
        result = await askOnce();
      }
      if (token !== requestRef.current) return;
      if (!result.ok) {
        const limited = "retryAfterSeconds" in result && typeof result.retryAfterSeconds === "number" ? result.retryAfterSeconds : 0;
        if (limited) cooldown.start(limited);
        if ("reason" in result && result.reason === "limit") setPaywallOpen(true);
        if (revising) {
          if (!source && editing) setEditing(editing);
          if (!limited) toast(result.error);
          return;
        }
        ensureUserMessage(threadId, stored);
        useAdvisor.getState().appendMessage(threadId, {
          id: crypto.randomUUID(),
          role: "assistant",
          content: result.error,
          createdAt: Date.now(),
          error: true,
        });
        return;
      }
      if (source) {
        // A length change edits only this answer. Keep later turns and the
        // original files intact, without reprocessing memory or scripture.
        useAdvisor.getState().updateMessage(threadId, source.id, { content: result.text });
        return;
      }
      if (revising) {
        // A retry of the same prompt still owns any pending extraction.
        const prior = thread.messages[index];
        if (prior.content === display) stored.createdAt = prior.createdAt;
        useAdvisor.getState().replaceUserAndDropTail(threadId, stored.id, stored);
      } else ensureUserMessage(threadId, stored);
      useAdvisor.getState().appendMessage(threadId, {
        id: crypto.randomUUID(),
        role: "assistant",
        content: result.text,
        createdAt: Date.now(),
      });
      try {
        sessionStorage.removeItem(lastPromptKey());
      } catch {
        /* The reply is already on screen. */
      }
      useAdvisor.getState().noteScripture(allowScripture);
      if (needsMemory(display, thread.messages[index], thread.messages[index + 1])) {
        memoryQueue.add({ threadId, messageId: stored.id, createdAt: stored.createdAt });
      }
    } catch {
      if (token !== requestRef.current) return;
      if (revising) {
        if (!source && editing) setEditing(editing);
        toast("Couldn’t update this reply. Try again.");
        return;
      }
      ensureUserMessage(threadId, stored);
      useAdvisor.getState().appendMessage(threadId, {
        id: crypto.randomUUID(),
        role: "assistant",
        content: "The advisor could not be reached. The server may be temporarily unreachable. (Server)",
        createdAt: Date.now(),
        error: true,
      });
    } finally {
      afterReply();
      if (token === requestRef.current) {
        setPending(false);
        setResizingId(null);
      }
    }
  }

  async function sendDraft() {
    if (chatDisabled) return;
    if (voice.active() && !(await voice.stop())) return;
    const text = draftRef.current.trim();
    void runAdvisor({
      text,
      length: "auto",
      attachments,
      mode: "new",
    });
  }

  function rerun(message: ChatMessage, length: LengthMode) {
    if (!active || chatDisabled || voice.active()) return;
    const index = active.messages.findIndex((item) => item.id === message.id);
    const prior = [...active.messages.slice(0, index)].reverse().find((item) => item.role === "user");
    if (!prior) return;
    void runAdvisor({
      text: prior.content,
      length,
      attachments: prior.files?.length ? prior.files : filesFromLegacy(prior.id, prior.images),
      mode: "revise",
      userMessageId: prior.id,
      answerId: message.id,
    });
  }

  function beginEdit(message: ChatMessage) {
    if (message.pendingAssets) {
      toast("Wait for the attachments to finish loading before editing.");
      return;
    }
    if (pending) return;
    setHoldId(null);
    setEditing({
      id: message.id,
      text: message.content,
      files: message.files?.length ? message.files : filesFromLegacy(message.id, message.images),
    });
  }

  async function copyPrompt(text: string) {
    const value = maskProfanity(text);
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        copied = true;
      }
    } catch {
      copied = false;
    }
    if (!copied) {
      const area = document.createElement("textarea");
      area.value = value;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.top = "0";
      area.style.left = "-9999px";
      document.body.appendChild(area);
      area.focus();
      area.select();
      copied = document.execCommand("copy");
      area.remove();
    }
    setHoldId(null);
    if (copied) toast("Copied");
    else toast("Copy failed.");
  }

  function placeHold(id: string, anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const below = rect.top < 64;
    setHoldPos({
      top: below ? Math.min(window.innerHeight - 56, rect.bottom + 8) : Math.max(12, rect.top - 52),
      right: Math.max(12, window.innerWidth - rect.right),
    });
    setHoldId(id);
  }

  function armHold(id: string, event: { pointerType: string; button: number; clientX: number; clientY: number; currentTarget: HTMLElement }) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    window.clearTimeout(holdTimer.current);
    const startX = event.clientX;
    const startY = event.clientY;
    const anchor = event.currentTarget;
    const move = (ev: PointerEvent) => {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 12) {
        window.clearTimeout(holdTimer.current);
        window.removeEventListener("pointermove", move);
      }
    };
    const up = () => {
      window.clearTimeout(holdTimer.current);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    holdTimer.current = window.setTimeout(() => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      placeHold(id, anchor);
    }, 400);
  }

  function saveEdit() {
    if (!editing || chatDisabled) return;
    void (async () => {
      if (voice.active() && !(await voice.stop())) return;
      void runAdvisor({
        text: editing.text,
        length: "auto",
        attachments: editing.files,
        mode: "revise",
        userMessageId: editing.id,
      });
    })();
  }

  function listen(message: ChatMessage) {
    if (voice.active()) return;
    if (speakingId === message.id) {
      stopReading();
      setSpeakingId(null);
      return;
    }
    const id = message.id;
    setSpeakingId(id);
    void readAloud(
      message.content,
      (chunk) => speak({ data: { text: chunk } }),
      () => setSpeakingId((current) => (current === id ? null : current)),
    );
  }

  function notePhotoLimit() {
    setLimitNote("10-photo limit reached — kept the first 10");
  }

  function beginDictation() {
    void voice.start(speakingId ? stopReading : undefined);
    setSpeakingId(null);
  }

  async function addFiles(list: FileList | null, target: "composer" | "edit") {
    const incoming = [...(list ?? [])];
    if (!incoming.length) return;
    const current = target === "edit" ? (editing?.files ?? []) : attachments;
    const room = MAX_ATTACHMENTS - current.length;
    if (room <= 0) {
      notePhotoLimit();
      return;
    }
    const batch = incoming.slice(0, room);
    if (batch.length < incoming.length) notePhotoLimit();
    const result = await ingestFiles(batch);
    result.notices.forEach((notice) => toast(notice));
    if (!result.items.length) return;
    if (target === "edit") {
      setEditing((row) =>
        row ? { ...row, files: [...row.files, ...result.items].slice(0, MAX_ATTACHMENTS) } : row,
      );
    } else {
      setAttachments((row) => [...row, ...result.items].slice(0, MAX_ATTACHMENTS));
    }
  }

  function openAttachMenu(target: "composer" | "edit", anchor: HTMLElement) {
    const current = target === "edit" ? (editing?.files.length ?? 0) : attachments.length;
    if (current >= MAX_ATTACHMENTS) {
      notePhotoLimit();
      return;
    }
    fileTarget.current = target;
    const rect = anchor.getBoundingClientRect();
    const width = 210;
    setAttachPos({
      left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
      bottom: Math.max(12, window.innerHeight - rect.top + 8),
    });
    setAttachOpen(true);
  }

  function pickAttachment(kind: "camera" | "photos" | "files") {
    setAttachOpen(false);
    const input = kind === "camera" ? cameraRef.current : kind === "photos" ? photosRef.current : docsRef.current;
    input?.click();
  }

  function exportActive() {
    if (!active) return;
    const body = active.messages
      .map((message) => `${message.role === "user" ? "You" : "THE 33 SECRETS AI"}\n${message.content}`)
      .join("\n\n");
    const blob = new Blob([`${active.title}\n\n${body}\n`], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${active.title.replace(/[^\w]+/g, "-").slice(0, 48) || "chat"}.txt`;
    link.click();
    URL.revokeObjectURL(url);
    setMenuOpen(false);
  }

  const filtered = threads
    .filter((thread) => {
      const needle = query.trim().toLowerCase();
      if (!needle) return true;
      return (
        thread.title.toLowerCase().includes(needle) ||
        thread.messages?.some((message) => message.content.toLowerCase().includes(needle))
      );
    })
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);

  return (
    <div className="app-shell flex h-dvh w-full max-w-[100vw] overflow-x-hidden text-fg">
      <Rail
        open={railOpen}
        query={query}
        threads={filtered}
        activeId={activeId}
        unlimited={unlimited}
        remaining={trial?.access === "transferred" ? undefined : trial?.remaining}
        onQuery={setQuery}
        onClose={() => setRailOpen(false)}
        onNew={() => {
          voice.cancel();
          useAdvisor.getState().openThread(null);
          setDraft("");
          draftRef.current = "";
          setAttachments([]);
          setEditing(null);
          if (window.innerWidth < 768) setRailOpen(false);
        }}
        onOpen={(id) => {
          if (id !== activeId) voice.cancel();
          useAdvisor.getState().openThread(id);
          if (window.innerWidth < 768) setRailOpen(false);
        }}
      />
      <div className="flex min-w-0 w-full max-w-full flex-1 flex-col overflow-x-hidden">
        <header className="brand-banner text-white">
          <div className="flex items-center gap-1 px-2 pt-2">
            <IconButton label={railOpen ? "Close menu" : "Open menu"} onClick={() => setRailOpen((open) => !open)}>
              <Menu className="size-5" />
            </IconButton>
            <div className="ml-auto flex items-center">
              <IconButton
                label="New chat"
                onClick={() => {
                  voice.cancel();
                  useAdvisor.getState().openThread(null);
                  setDraft("");
                  draftRef.current = "";
                  setAttachments([]);
                  setEditing(null);
                }}
              >
                <Pencil className="size-5" />
              </IconButton>
              <div className="relative">
                <IconButton label="Chat actions" onClick={() => setMenuOpen((open) => !open)}>
                  <span className="text-xl leading-none text-white">⋮</span>
                </IconButton>
              {menuOpen && (
                <>
                  <button className="fixed inset-0 z-30 cursor-default" aria-label="Close menu" onClick={() => setMenuOpen(false)} />
                  <div className="absolute right-0 z-40 mt-1 max-h-[calc(100dvh-4rem)] w-64 overflow-y-auto rounded-2xl border border-gold/30 bg-surface p-1 shadow-xl">
                    <MenuItem
                      disabled={!active}
                      label={active?.pinned ? "Unpin chat" : "Pin chat"}
                      icon={active?.pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
                      onClick={() => {
                        if (active) useAdvisor.getState().togglePin(active.id);
                        setMenuOpen(false);
                      }}
                    />
                    <MenuItem
                      disabled={!active}
                      label="Rename"
                      icon={<Pencil className="size-4" />}
                      onClick={() => {
                        setRenameValue(active?.title ?? "");
                        setRenameOpen(true);
                        setMenuOpen(false);
                      }}
                    />
                    <MenuItem disabled={!active} label="Export thread" icon={<Download className="size-4" />} onClick={exportActive} />
                    <MenuItem
                      label="Memory vault"
                      icon={<Brain className="size-4" />}
                      onClick={() => {
                        setMemoryOpen(true);
                        setMenuOpen(false);
                      }}
                    />
                    {!unlimited && <MenuItem
                      label="Membership"
                      icon={<Check className="size-4" />}
                      onClick={() => {
                        setPaywallOpen(true);
                        setMenuOpen(false);
                      }}
                    />}
                    {currentUser?.emailVerified && <BillingPortal key={currentUser.id} beforeLeave={saveCheckoutDraft} />}
                    <MenuItem
                      disabled={!active}
                      label="Delete"
                      icon={<Trash2 className="size-4" />}
                      onClick={() => {
                        setDeleteOpen(true);
                        setMenuOpen(false);
                      }}
                    />
                  </div>
                </>
              )}
            </div>
          </div>
          </div>
          <div className="flex flex-col items-center px-3 pt-0 pb-2">
            <h1 className="banner-brand w-full max-w-full">33 SECRETS</h1>
            <p className="banner-tag">UNFILTERED RED PILL DATING ADVICE</p>
          </div>
          <div className="gold-rule" />
        </header>
        {retrySync && (
          <div role="alert" className="border-b border-gold/30 bg-surface px-4 py-2 text-center text-sm text-muted">
            Sync interrupted. Keep this tab open to save your changes.{" "}
            <button className="font-semibold text-gold-light underline" onClick={retrySync}>Retry</button>
          </div>
        )}

        <div className="scroll-thin min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto">
          <div className="message-pad mx-auto flex min-h-full w-full max-w-3xl flex-col py-6">
            {showEmblem && (
              <div className="flex flex-1 items-center justify-center py-8">
                <Emblem />
              </div>
            )}
            {active && (
              <div className="space-y-6">
                {active.messages?.map((message) =>
                  message.role === "user" ? (
                    editing?.id === message.id ? (
                      <div key={message.id} className="flex justify-end">
                        <div className="w-full max-w-lg">
                          <AttachmentStrip
                            items={editing.files}
                            notice={limitNote}
                            onPreview={setPhotoPreview}
                            onRemove={(id) => {
                              setLimitNote("");
                              setEditing((row) =>
                                row ? { ...row, files: row.files.filter((file) => file.id !== id) } : row,
                              );
                            }}
                          />
                          <div className="composer rounded-3xl border p-2">
                            <textarea
                              value={editing.text}
                              rows={3}
                              aria-label="Edit message"
                              className="chat-copy max-h-48 w-full resize-none bg-transparent px-2 py-2 text-base text-white outline-none"
                              onChange={(event) => {
                                const next = event.target.value;
                                setEditing((row) =>
                                  row
                                    ? {
                                        ...row,
                                        text: next.length - row.text.length > 1 ? maskProfanity(next) : maskOnBoundary(next),
                                      }
                                    : row,
                                );
                              }}
                            />
                            <div className="mt-1 flex items-center justify-between gap-2">
                              <button type="button" className="h-11 px-3 text-sm text-white" onClick={() => setEditing(null)}>
                                Cancel
                              </button>
                              <div className="flex items-center gap-1">
                                <IconButton
                                  label="Add files"
                                  disabled={editing.files.length >= MAX_ATTACHMENTS}
                                  onClick={(event) => openAttachMenu("edit", event.currentTarget)}
                                >
                                  <ImagePlus className="size-5 text-gold" />
                                </IconButton>
                                <button
                                  type="button"
                                  aria-label="Save and send"
                                  disabled={chatDisabled}
                                  className="send-btn flex h-11 items-center gap-2 rounded-full px-4 disabled:opacity-40"
                                  onClick={saveEdit}
                                >
                                  <ArrowUp className="size-5" />
                                  <span className="brand-title text-sm">Save & send</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div key={message.id} className="relative flex flex-col items-end gap-1">
                        <div
                          className="user-bubble relative max-w-full rounded-3xl rounded-br-md px-4 py-3 sm:max-w-lg"
                          onContextMenu={(event) => {
                            event.preventDefault();
                            placeHold(message.id, event.currentTarget);
                          }}
                          onPointerDown={(event) => armHold(message.id, event)}
                        >
                          {message.pendingAssets && <p className="text-sm text-muted">{retrySync ? "Attachments unavailable. Retry sync to load them." : "Loading attachments…"}</p>}
                          <AttachmentStrip
                            items={message.files?.length ? message.files : filesFromLegacy(message.id, message.images)}
                            onPreview={setPhotoPreview}
                          />
                          <p className="chat-copy text-base text-pretty">{maskProfanity(message.content)}</p>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            className="flex items-center gap-1 px-2 text-xs text-gold"
                            onClick={() => void copyPrompt(message.content)}
                          >
                            <Copy className="size-3.5" />
                            Copy
                          </button>
                          <button
                            type="button"
                            className="flex items-center gap-1 px-2 text-xs text-gold"
                            onClick={() => beginEdit(message)}
                          >
                            <Pencil className="size-3.5" />
                            Edit
                          </button>
                          {active.messages[active.messages.indexOf(message) + 1]?.error && (
                            <button
                              type="button"
                              disabled={chatDisabled}
                              className="flex items-center gap-1 px-2 text-xs text-gold disabled:opacity-40"
                              onClick={() => {
                                void runAdvisor({
                                  text: message.content,
                                  length: "auto",
                                  attachments: message.files?.length
                                    ? message.files
                                    : filesFromLegacy(message.id, message.images),
                                  mode: "revise",
                                  userMessageId: message.id,
                                });
                              }}
                            >
                              Retry This Message
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  ) : (
                    <article key={message.id} className="max-w-3xl" aria-live="polite">
                      <div className="mb-2 flex items-center gap-2">
                        <p className="impact-title text-[26px] sm:text-[28px]">33 SECRETS</p>
                      </div>
                      {message.error ? (
                        <p className="chat-copy text-base text-fg">{message.content}</p>
                      ) : (
                        <RichText text={message.content} />
                      )}
                      <div className="mt-3 flex flex-wrap items-center gap-1 border-t border-gold/20 pt-2">
                        {!message.error && (
                          <TextAction
                            label={speakingId === message.id ? "Stop" : "Listen"}
                            onClick={() => listen(message)}
                          >
                            {speakingId === message.id ? <Square className="size-4" /> : <Volume2 className="size-4" />}
                          </TextAction>
                        )}
                        {!message.error && (
                          <RevisionActions
                            text={message.content}
                            disabled={chatDisabled}
                            revise={(mode) => rerun(message, mode)}
                          />
                        )}
                        <TextAction label="Try again" disabled={chatDisabled} onClick={() => rerun(message, "auto")}>
                          <ActionGlyph kind="retry" />
                        </TextAction>
                        {!message.error && (
                          <TextAction
                            label="Copy"
                            onClick={() => {
                              void navigator.clipboard.writeText(message.content);
                              toast("Copied.");
                            }}
                          >
                            <Copy className="size-4" />
                          </TextAction>
                        )}
                        {!message.error && (
                          <>
                            <IconButton
                              label="Useful"
                              className={message.feedback === "up" ? "thumb-on" : "thumb-off"}
                              pressed={message.feedback === "up"}
                              onClick={() =>
                                useAdvisor.getState().updateMessage(active.id, message.id, {
                                  feedback: message.feedback === "up" ? undefined : "up",
                                })
                              }
                            >
                              <ThumbsUp className="size-4" />
                            </IconButton>
                            <IconButton
                              label="Not useful"
                              className={message.feedback === "down" ? "thumb-on" : "thumb-off"}
                              pressed={message.feedback === "down"}
                              onClick={() =>
                                useAdvisor.getState().updateMessage(active.id, message.id, {
                                  feedback: message.feedback === "down" ? undefined : "down",
                                })
                              }
                            >
                              <ThumbsDown className="size-4" />
                            </IconButton>
                          </>
                        )}
                      </div>
                      {resizingId === message.id && <p role="status" className="working-line">Revising this answer…</p>}
                    </article>
                  ),
                )}
                {showPendingAtEnd && <p className="working-line">33 SECRETS is working...</p>}
                <div ref={endRef} />
              </div>
            )}
          </div>
        </div>

        <div className="composer-dock shrink-0 px-3 pt-2 pb-4">
          {cooldown.seconds > 0 && (
            <p role="status" className="pb-2 text-center text-sm text-gold">
              Advisor at capacity. Try again in{" "}
              <span role="timer" aria-live="off" className="tabular-nums">
                {cooldown.seconds} {cooldown.seconds === 1 ? "second" : "seconds"}.
              </span>
            </p>
          )}
          {!unlimited && (
            <p className="free-preview pb-2 text-center tabular-nums">
              {trial?.access === "transferred" ? (
                <a className="underline" href="/login">{transferredTrialMessage}</a>
              ) : trial ? (
                trialLabel(trial.freeResponseCap, trial.remaining)
              ) : trialError ? (
                <button type="button" className="underline" onClick={() => void refreshTrial()}>
                  Couldn’t load free responses. Retry
                </button>
              ) : "Checking free responses…"}
            </p>
          )}
          {unlimited && (
            <p className="preview-count pb-2 text-center text-xs">
              {unlimited}
            </p>
          )}
          {(attachments.length > 0 || limitNote) && (
            <AttachmentStrip
              items={attachments}
              notice={limitNote}
              onPreview={setPhotoPreview}
              onRemove={(id) => {
                setLimitNote("");
                setAttachments((current) => current.filter((item) => item.id !== id));
              }}
            />
          )}
          <div className="relative mx-auto max-w-3xl">
            {voice.micError && (
              <div className="mb-2 flex items-center gap-2 rounded-2xl border border-gold/50 bg-canvas pl-3 text-sm text-white">
                <p role="alert" className="flex-1 py-2">{voice.micError}</p>
                <IconButton label="Dismiss microphone error" onClick={voice.dismissError}>
                  <X className="size-4" />
                </IconButton>
              </div>
            )}
            {(voice.listening || voice.transcribing) && (
              <ListeningBar
                analyser={voice.analyser}
                starting={voice.starting}
                transcribing={voice.transcribing}
                onStop={() => void voice.stop()}
              />
            )}
            <div className="composer relative flex items-end gap-1 rounded-3xl py-1 pr-1 pl-1">
              <input
                ref={cameraRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(event) => {
                  void addFiles(event.target.files, fileTarget.current);
                  event.target.value = "";
                }}
              />
              <input
                ref={photosRef}
                type="file"
                accept="image/*,video/*"
                multiple
                className="hidden"
                onChange={(event) => {
                  void addFiles(event.target.files, fileTarget.current);
                  event.target.value = "";
                }}
              />
              <input
                ref={docsRef}
                type="file"
                accept={DOC_ACCEPT}
                multiple
                className="hidden"
                onChange={(event) => {
                  void addFiles(event.target.files, fileTarget.current);
                  event.target.value = "";
                }}
              />
              <IconButton
                label="Add files"
                disabled={voice.transcribing || attachments.length >= MAX_ATTACHMENTS}
                onClick={(event) => openAttachMenu("composer", event.currentTarget)}
              >
                <ImagePlus className="composer-icon size-5" />
              </IconButton>
              <label className="sr-only" htmlFor="composer">
                Message
              </label>
              <textarea
                id="composer"
                ref={boxRef}
                readOnly={voice.transcribing}
                rows={1}
                value={draft}
                placeholder="Ask it straight"
                className="chat-copy max-h-40 min-h-11 flex-1 resize-none bg-transparent py-3 text-base text-white outline-none placeholder:text-placeholder"
                onChange={(event) => {
                  const next = event.target.value;
                  const masked = next.length - draft.length > 1 ? maskProfanity(next) : maskOnBoundary(next);
                  draftRef.current = masked;
                  setDraft(masked);
                  const el = event.target;
                  el.style.height = "auto";
                  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    sendDraft();
                  }
                }}
              />
              <IconButton
                label={voice.listening ? "Stop dictation" : "Dictate"}
                pressed={voice.listening}
                disabled={voice.transcribing}
                onClick={() => {
                  if (voice.active()) {
                    void voice.stop();
                    return;
                  }
                  beginDictation();
                }}
              >
                <Mic className="composer-icon size-5" />
              </IconButton>
              <button
                type="button"
                aria-label="Send"
                disabled={chatDisabled || voice.starting || voice.transcribing || (!voice.listening && !draft.trim() && attachments.length === 0)}
                className="send-btn mb-0.5 flex size-11 items-center justify-center rounded-full disabled:opacity-40"
                onClick={() => sendDraft()}
              >
                <ArrowUp className="size-5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {attachOpen && (
        <>
          <button type="button" className="fixed inset-0 z-40 cursor-default" aria-label="Close attachments" onClick={() => setAttachOpen(false)} />
          <div className="attach-menu" role="menu" style={{ left: attachPos.left, bottom: attachPos.bottom }}>
            <button type="button" role="menuitem" onClick={() => pickAttachment("camera")}>
              <Camera className="size-4" />
              Camera
            </button>
            <button type="button" role="menuitem" onClick={() => pickAttachment("photos")}>
              <ImageIcon className="size-4" />
              Photos
            </button>
            <button type="button" role="menuitem" onClick={() => pickAttachment("files")}>
              <FileText className="size-4" />
              Files
            </button>
          </div>
        </>
      )}

      {holdId && active && (
        <div
          className="prompt-hold"
          role="menu"
          ref={holdMenuRef}
          style={{ top: holdPos.top, right: holdPos.right }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const message = active.messages.find((item) => item.id === holdId);
              if (message) void copyPrompt(message.content);
              else setHoldId(null);
            }}
          >
            <Copy className="size-4" />
            Copy
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const message = active.messages.find((item) => item.id === holdId);
              if (message) beginEdit(message);
              else setHoldId(null);
            }}
          >
            <Pencil className="size-4" />
            Edit
          </button>
        </div>
      )}

      {photoPreview && <PhotoLightbox src={photoPreview} onClose={() => setPhotoPreview(null)} />}
      {paywallOpen && trial && !unlimited && (
        <Paywall
          beforeLeave={saveCheckoutDraft}
          initialPlan={returnPlan}
          onClose={() => setPaywallOpen(false)}
        />
      )}
      {memoryOpen && <MemoryVault memory={memory} onSave={(value) => {
        memoryQueue.clear();
        useAdvisor.getState().setMemory(value);
      }} onClose={() => setMemoryOpen(false)} />}
      {renameOpen && active && (
        <Modal title="Rename chat" onClose={() => setRenameOpen(false)}>
          <input
            value={renameValue}
            maxLength={72}
            onChange={(event) => setRenameValue(event.target.value)}
            className="w-full rounded-xl border border-line bg-canvas px-3 py-3 text-base outline-none"
          />
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="h-11 rounded-full px-4 text-sm text-muted" onClick={() => setRenameOpen(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn-crimson h-11 rounded-full px-4 text-sm"
              onClick={() => {
                useAdvisor.getState().renameThread(active.id, renameValue.trim());
                setRenameOpen(false);
              }}
            >
              Save
            </button>
          </div>
        </Modal>
      )}
      {deleteOpen && active && (
        <Modal title="Delete this chat?" onClose={() => setDeleteOpen(false)}>
          <p className="text-sm text-pretty text-muted">
            {currentUser ? "This deletes the chat and its attachments across your devices." : "This deletes the chat and its attachments on this browser."} Saved facts in the memory vault stay.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" className="h-11 rounded-full px-4 text-sm text-muted" onClick={() => setDeleteOpen(false)}>
              Keep it
            </button>
            <button
              type="button"
              className="btn-crimson h-11 rounded-full px-4 text-sm"
              onClick={() => {
                voice.cancel();
                useAdvisor.getState().deleteThread(active.id);
                setDeleteOpen(false);
              }}
            >
              Delete
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function Rail({
  open,
  query,
  threads,
  activeId,
  unlimited,
  remaining,
  onQuery,
  onClose,
  onNew,
  onOpen,
}: {
  open: boolean;
  query: string;
  threads: Thread[];
  activeId: string | null;
  unlimited: string | null;
  remaining: number | undefined;
  onQuery: (value: string) => void;
  onClose: () => void;
  onNew: () => void;
  onOpen: (id: string) => void;
}) {
  const body = (
    <>
      <div className="px-4 pt-5 pb-4">
        <p className="impact-title text-[26px] leading-none">33 SECRETS</p>
        <p className="rail-tag mt-2">UNFILTERED RED PILL DATING ADVICE</p>
      </div>
      <div className="px-3">
        <button
          type="button"
          className="btn-crimson flex h-11 w-full items-center justify-center gap-2 rounded-full text-sm"
          onClick={onNew}
        >
          <Pencil className="size-4" />
          New chat
        </button>
      </div>
      <div className="px-3 pt-3">
        <label className="relative block">
          <span className="sr-only">Search chats</span>
          <Search className="pointer-events-none absolute top-3 left-3 size-4 text-muted" />
          <input
            value={query}
            onChange={(event) => onQuery(event.target.value)}
            placeholder="Search topic or her name"
            className="h-11 w-full rounded-xl border border-gold/30 bg-canvas pr-3 pl-9 font-sans text-sm outline-none placeholder:text-muted"
          />
        </label>
      </div>
      <div className="scroll-thin mt-3 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {threads.length === 0 && <p className="px-3 py-6 text-sm text-muted">No chats yet. Ask the first hard question.</p>}
        <ul className="space-y-1">
          {threads.map((thread) => (
            <li key={thread.id}>
              <button
                type="button"
                onClick={() => onOpen(thread.id)}
                className={cn(
                  "flex w-full items-center gap-2 rounded-xl px-3 py-3 text-left font-sans normal-case tracking-normal",
                  thread.id === activeId ? "bg-raised" : "hover:bg-raised",
                )}
              >
                {thread.pinned && <Pin className="size-3.5 shrink-0 text-fg" />}
                <span className="truncate text-sm">{thread.title}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="border-t border-line px-4 py-3 text-xs text-muted">
        <UserButton />
        {unlimited ?? (remaining !== undefined && `${remaining} free ${remaining === 1 ? "response" : "responses"} left`)}
      </div>
    </>
  );

  return (
    <>
      <aside className={cn("hidden w-72 shrink-0 flex-col border-r border-gold/25 bg-surface md:flex", !open && "md:hidden")}>
        {body}
      </aside>
      {open && (
        <div className="md:hidden">
          <button type="button" className="scrim fixed inset-0 z-30" aria-label="Dismiss menu" onClick={onClose} />
          <aside className="fixed inset-y-0 left-0 z-40 flex w-72 max-w-[85vw] flex-col border-r border-gold/25 bg-surface">
            {body}
          </aside>
        </div>
      )}
    </>
  );
}

function Paywall({
  beforeLeave,
  onClose,
  initialPlan,
}: {
  onClose: () => void;
  initialPlan: "monthly" | "annual";
  beforeLeave: () => void;
}) {
  const currentUser = useCurrentUser();
  const needsSignIn = authEnabled && !currentUser;
  const benefits = [
    "Unfiltered read on her behavior",
    "Memory that keeps her name & timeline",
    "Read-aloud for the drive and gym",
    "Screenshot reads",
  ];

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center">
      <button type="button" className="scrim absolute inset-0" aria-label="Close dialog" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Unlock Unlimited Access"
        className="relative z-10 max-h-dvh w-full max-w-md overflow-y-auto rounded-t-3xl bg-[#1A1A1E] px-5 pt-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] shadow-2xl"
      >
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-[#8F6B22] via-[#F2D27A] to-[#8F6B22]" />
        <button
          type="button"
          aria-label="Close"
          className="absolute top-3 right-3 flex size-8 items-center justify-center text-[#A7A29A]"
          onClick={onClose}
        >
          <X className="size-4" strokeWidth={1.75} />
        </button>
        <h2 className="pr-8 font-sans text-[1.65rem] leading-tight font-bold text-white">Unlock Unlimited Access</h2>
        <p className="mt-2 text-sm leading-snug text-[#B7B1A8]">
          Keep her name, the timeline, and unfiltered reads — without starting over.
        </p>
        <ul className="mt-5 space-y-2.5">
          {benefits.map((item) => (
            <li key={item} className="flex items-center gap-2.5 font-sans text-sm text-white">
              <Check className="size-4 shrink-0 text-[#E8C66A]" strokeWidth={2.5} />
              {item}
            </li>
          ))}
        </ul>
        <div className="mt-5">
          <MembershipPlans beforeLeave={beforeLeave} initialPlan={initialPlan} needsSignIn={needsSignIn} needsVerification={currentUser?.emailVerified === false} />
        </div>
      </div>
    </div>
  );
}

function MemoryVault({ memory, onSave, onClose }: { memory: MemoryProfile; onSave: (value: MemoryProfile) => void; onClose: () => void }) {
  // Keep manual edits while reflecting pending updates to untouched fields.
  const [edited, setEdited] = useState<Partial<MemoryProfile>>({});
  const draft = { ...memory, ...edited };
  const [confirmClear, setConfirmClear] = useState(false);

  function setField(key: keyof Omit<MemoryProfile, "women">, value: string) {
    setEdited({ ...edited, [key]: value });
  }

  function setWomen(women: MemoryProfile["women"]) {
    setEdited({ ...edited, women });
  }

  return (
    <Modal title="Memory vault" onClose={onClose}>
      <p className="mb-3 text-sm text-pretty text-muted">
        Facts the advisor keeps across chats. Edit anything that is wrong. He will not make you repeat a name you already gave.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        {(
          [
            ["name", "Your name"],
            ["age", "Age"],
            ["location", "Location"],
            ["faith", "Faith"],
            ["career", "Work"],
            ["pets", "Pets"],
          ] as const
        ).map(([key, label]) => (
          <label key={key} className="block text-xs font-semibold tracking-widest text-muted">
            {label}
            <input
              value={draft[key]}
              onChange={(event) => setField(key, event.target.value)}
              className="mt-1 h-11 w-full rounded-xl border border-line bg-canvas px-3 text-sm font-normal tracking-normal text-fg outline-none"
            />
          </label>
        ))}
      </div>
      <label className="mt-3 block text-xs font-semibold tracking-widest text-muted">
        Notes
        <textarea
          value={draft.notes}
          onChange={(event) => setField("notes", event.target.value)}
          rows={3}
          className="mt-1 w-full rounded-xl border border-line bg-canvas px-3 py-2 text-sm font-normal tracking-normal text-fg outline-none"
        />
      </label>
      <div className="mt-4">
        <div className="flex items-center justify-between">
          <p className="text-xs font-semibold tracking-widest text-muted">Women</p>
          <button
            type="button"
            className="text-sm text-gold"
            onClick={() =>
              setWomen([...draft.women, { id: crypto.randomUUID(), name: "", details: "" }])
            }
          >
            Add
          </button>
        </div>
        <div className="mt-2 space-y-2">
          {draft.women.length === 0 && <p className="text-sm text-muted">No one saved yet.</p>}
          {draft.women.map((woman) => (
            <div key={woman.id} className="grid gap-2 rounded-xl border border-line p-2 sm:grid-cols-[1fr_2fr_auto]">
              <input
                value={woman.name}
                placeholder="Name"
                aria-label="Her name"
                onChange={(event) =>
                  setWomen(
                    draft.women.map((item) =>
                      item.id === woman.id ? { ...item, name: event.target.value } : item,
                    ),
                  )
                }
                className="h-11 rounded-lg border border-line bg-canvas px-3 text-sm outline-none"
              />
              <input
                value={woman.details}
                placeholder="How you met, status, what you saw"
                aria-label="Details"
                onChange={(event) =>
                  setWomen(
                    draft.women.map((item) =>
                      item.id === woman.id ? { ...item, details: event.target.value } : item,
                    ),
                  )
                }
                className="h-11 rounded-lg border border-line bg-canvas px-3 text-sm outline-none"
              />
              <button
                type="button"
                aria-label={`Remove ${woman.name || "entry"}`}
                className="flex h-11 items-center justify-center rounded-lg px-3 text-muted"
                onClick={() =>
                  setWomen(draft.women.filter((item) => item.id !== woman.id))
                }
              >
                <X className="size-4" />
              </button>
            </div>
          ))}
        </div>
      </div>
      <div className="mt-4 flex items-center justify-between gap-2">
        {confirmClear ? (
          <button
            type="button"
            className="text-sm text-gold"
            onClick={() => {
              setEdited({});
              onSave(EMPTY_MEMORY);
              setConfirmClear(false);
              toast("Saved facts cleared.");
            }}
          >
            Confirm clear
          </button>
        ) : (
          <button type="button" className="text-sm text-muted" onClick={() => setConfirmClear(true)}>
            Clear saved facts
          </button>
        )}
        <div className="flex gap-2">
          <button type="button" className="h-11 rounded-full px-4 text-sm text-muted" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn-crimson h-11 rounded-full px-4 text-sm"
            onClick={() => {
              const cleaned = {
                ...draft,
                women: draft.women.filter((woman) => woman.name.trim()),
              };
              onSave(cleaned);
              toast("Memory vault saved.");
              onClose();
            }}
          >
            Save
          </button>
        </div>
      </div>
    </Modal>
  );
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center sm:items-center">
      <button type="button" className="scrim absolute inset-0" aria-label="Close dialog" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="scroll-thin relative z-10 max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-line bg-surface p-5 shadow-xl sm:rounded-3xl"
      >
        <div className="mb-3 flex items-start justify-between gap-3">
          <h2 className="font-display text-3xl tracking-wide text-balance">{title}</h2>
          <button type="button" aria-label="Close" className="flex size-11 items-center justify-center text-muted" onClick={onClose}>
            <X className="size-5" />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function IconButton({
  label,
  onClick,
  children,
  pressed,
  className,
  disabled,
}: {
  label: string;
  onClick: (event: { currentTarget: HTMLButtonElement }) => void;
  children: ReactNode;
  pressed?: boolean;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex size-11 items-center justify-center rounded-full text-white hover:bg-white/10 disabled:opacity-40",
        pressed && !className && "bg-raised",
        className,
      )}
    >
      {children}
    </button>
  );
}

function ActionGlyph({ kind }: { kind: "down" | "up" | "retry" }) {
  if (kind === "retry") {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d="M13 8.2a5 5 0 1 1-1.45-3.55" stroke="#FFFFFF" strokeWidth="1.75" strokeLinecap="round" />
        <path d="M11.6 2.3v3.1H8.5" stroke="#FFFFFF" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  const up = kind === "up";
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d={up ? "M8 13.2V3.2" : "M8 2.8v10"}
        stroke="#FFFFFF"
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <path
        d={up ? "M4.4 6.4 8 2.8l3.6 3.6" : "M4.4 9.6 8 13.2l3.6-3.6"}
        stroke="#FFFFFF"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function RevisionActions({ text, disabled, revise }: {
  text: string;
  disabled: boolean;
  revise: (mode: RevisionMode) => void;
}) {
  // Typing a draft or ticking the cooldown should not recount the whole thread.
  const shorter = useMemo(() => revisionTarget(text, "shorter"), [text]);
  const longer = useMemo(() => revisionTarget(text, "longer"), [text]);
  return (
    <>
      <TextAction label="Shorter" disabled={disabled || !shorter} onClick={() => revise("shorter")}>
        <ActionGlyph kind="down" />
      </TextAction>
      <TextAction label="Longer" disabled={disabled || !longer} onClick={() => revise("longer")}>
        <ActionGlyph kind="up" />
      </TextAction>
    </>
  );
}

function TextAction({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="brand-title inline-flex h-10 items-center gap-1 rounded-full px-3 text-sm text-fg hover:bg-raised disabled:opacity-40"
    >
      {children}
      {label}
    </button>
  );
}

function MenuItem({
  label,
  icon,
  onClick,
  disabled,
}: {
  label: string;
  icon: ReactNode;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="brand-title flex h-11 w-full items-center gap-2 rounded-xl px-3 text-left text-sm text-fg hover:bg-raised disabled:opacity-40"
    >
      {icon}
      {label}
    </button>
  );
}
