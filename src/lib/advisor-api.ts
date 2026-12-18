import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { advisorMiddleware } from "@/lib/auth/middleware";
import { advisorSystem, withAdvisorSystem } from "@/lib/advisor-prompt";
import { maskProfanity } from "@/lib/profanity";
import type { MemoryProfile } from "@/lib/memory";
import type { ChatContent } from "./advisor-chat.server";
import { advisorCapacity } from "./advisor-capacity";
import { MAX_REVISION_CHARS, revisionTarget } from "./advisor-revision";

const askSchema = z.object({
  requestId: z.uuid(),
  engine: z.enum(["grok", "chatgpt", "gemini"]),
  lengthModifier: z.enum(["auto", "shorter", "longer"]),
  previousAnswer: z.string().max(MAX_REVISION_CHARS).optional(),
  memory: z.string().max(8000),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(28000),
      }),
    )
    .min(1)
    .max(12),
  imageDataUrls: z.array(z.string().max(400_000)).max(16).optional(),
  scripture: z.enum(["allow", "forbid"]),
});

const extractSchema = z.object({
  memory: z.string().max(8000),
  userText: z.string().max(8000),
  assistantText: z.string().max(8000),
});

const speakSchema = z.object({
  text: z.string().min(1).max(1400),
});

const transcribeSchema = z.object({
  // Up to 40 seconds of base64-encoded 16 kHz mono PCM WAV.
  audioBase64: z.string().max(1_710_000).startsWith("UklGR").base64(),
});

const POISON =
  /the advisor (couldn't answer|could not be reached|timed out|is offline|is at capacity|is catching his breath|came back empty)|server is temporarily unreachable|that message (could not be sent|was too large)|error \d{3}|\(timeout\)|\(network\)|\(server\)|\(offline\)/i;

if (typeof window === "undefined" && !(globalThis as { __secretsGuard?: boolean }).__secretsGuard) {
  (globalThis as { __secretsGuard?: boolean }).__secretsGuard = true;
  process.on("unhandledRejection", (error) => {
    console.error("advisor unhandled rejection", error);
  });
  process.on("uncaughtException", (error) => {
    console.error("advisor uncaught exception", error);
  });
}

export function packAdvisorMessages(
  messages: { role?: string; content?: unknown; error?: boolean }[],
): { role: "user" | "assistant"; content: string }[] {
  const clean: { role: "user" | "assistant"; content: string }[] = [];
  for (const message of messages) {
    if (!message || message.error) continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (typeof message.content !== "string") continue;
    const content = message.content
      .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+/gi, "[image]")
      .trim();
    if (!content) continue;
    if (message.role === "assistant" && POISON.test(content)) continue;
    const last = clean[clean.length - 1];
    if (last && last.role === message.role) {
      last.content = `${last.content}\n\n${content}`.slice(0, 28000);
      continue;
    }
    clean.push({ role: message.role, content: content.slice(0, 28000) });
  }
  if (!clean.length) return [];
  const latest = clean[clean.length - 1];
  const latestContent = latest.content.slice(0, 28000);
  let budget = 40000 - latestContent.length;
  const older: { role: "user" | "assistant"; content: string }[] = [];
  for (let index = clean.length - 2; index >= 0 && budget > 280 && older.length < 11; index -= 1) {
    const content = clean[index].content.slice(0, Math.min(3500, budget));
    if (!content.trim()) continue;
    older.unshift({ role: clean[index].role, content });
    budget -= content.length;
  }
  const packed = [...older, { role: latest.role, content: latestContent }];
  const alternating: { role: "user" | "assistant"; content: string }[] = [];
  for (const message of packed) {
    const last = alternating[alternating.length - 1];
    if (last && last.role === message.role) {
      last.content = `${last.content}\n\n${message.content}`.slice(0, 28000);
    } else {
      alternating.push({ ...message });
    }
  }
  while (alternating.length && alternating[0].role !== "user") alternating.shift();
  return alternating;
}

function imageUrlOk(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const compact = value.replace(/\s+/g, "");
  if (!/^data:image\/(?:jpeg|jpg|png|webp);base64,[a-z0-9+/=]+$/i.test(compact)) return undefined;
  return compact;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export const askAdvisor = createServerFn({ method: "POST" })
  .middleware([advisorMiddleware])
  .validator((input: unknown) => {
    const row = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
    const rawMessages = Array.isArray(row.messages) ? row.messages : [];
    const messages = packAdvisorMessages(
      rawMessages.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const entry = item as { role?: unknown; content?: unknown; error?: unknown };
        return [
          {
            role: typeof entry.role === "string" ? entry.role : undefined,
            content: entry.content,
            error: entry.error === true,
          },
        ];
      }),
    );
    const images = Array.isArray(row.imageDataUrls)
      ? row.imageDataUrls
          .filter((item): item is string => typeof item === "string" && item.length > 0)
          .map((item) => item.slice(0, 400_000))
          .slice(0, 16)
      : undefined;
    return askSchema.parse({
      requestId: row.requestId,
      engine: row.engine === "chatgpt" || row.engine === "gemini" ? row.engine : "grok",
      lengthModifier: row.lengthModifier === "shorter" || row.lengthModifier === "longer" ? row.lengthModifier : "auto",
      previousAnswer: row.lengthModifier === "shorter" || row.lengthModifier === "longer" ? row.previousAnswer : undefined,
      memory: typeof row.memory === "string" ? row.memory.slice(0, 8000) : "",
      messages,
      imageDataUrls: images?.length ? images : undefined,
      scripture: row.scripture === "allow" ? "allow" : "forbid",
    });
  })
  .handler(async ({ data, context }) => {
    try {
      const memory = data.memory.slice(0, 8000);
      const system = advisorSystem({
        memory,
        scripture: data.scripture,
      });
      const withSystem = (turns: { role: "user" | "assistant" | "system"; content: ChatContent }[]) =>
        withAdvisorSystem(turns, system);
      const packed = packAdvisorMessages(data.messages);
      if (!packed.length || packed[packed.length - 1]?.role !== "user") {
        return { ok: false as const, error: "That message could not be sent. (Error 400)" };
      }
      const history = packed.map((message) => ({
        role: message.role,
        content: maskProfanity(message.content) as ChatContent,
      }));
      const images = (data.imageDataUrls ?? []).map((item) => imageUrlOk(item)).filter((item): item is string => !!item);
      if (images.length) {
        const last = history[history.length - 1];
        if (last && last.role === "user" && typeof last.content === "string") {
          last.content = [
            { type: "text", text: last.content || "Read these photos and advise me." },
            ...images.map((url) => ({ type: "image_url" as const, image_url: { url } })),
          ];
        }
      }
      const { completeFully, reviseAnswer } = await import("./advisor-chat.server");
      const { withTrial } = await import("./limited-reply.server");
      if (data.lengthModifier !== "auto") {
        const source = maskProfanity(data.previousAnswer?.trim() ?? "");
        const target = revisionTarget(source, data.lengthModifier);
        if (!target || POISON.test(source) || images.length !== (data.imageDataUrls?.length ?? 0)) {
          return { ok: false as const, error: "This answer can’t be revised. The original is unchanged." };
        }
        return await withTrial(context.userId, data.requestId, (signal) =>
          reviseAnswer(history, source, target, signal),
        );
      }
      const maxTokens = 4096;
      return await withTrial(context.userId, data.requestId, async (signal) => {
        let result = await completeFully(withSystem(history), maxTokens, signal);
        if (!result.ok && /\(Error 400\)/.test(result.error) && history.length > 1) {
          const last = history[history.length - 1];
          console.error("advisor follow-up rejected, retrying the latest turn only");
          result = await completeFully(
            withSystem([{ role: "user", content: last.content }]),
            Math.min(maxTokens, 4096),
            signal,
          );
        }
        const retryable = !result.ok && !("reason" in result) && images.length > 0 && !/offline/i.test(result.error);
        if (retryable) {
          result = await completeFully(
            withSystem(
              packed.map((message) => ({
                role: message.role,
                content: maskProfanity(message.content),
              })),
            ),
            maxTokens,
            signal,
          );
          if (result.ok) {
            result = {
              ok: true,
              text: `I could not read those photos, so this is from your words alone.\n\n${result.text}`,
            };
          }
        }
        return result;
      });
    } catch (error) {
      console.error("advisor route crashed", error instanceof Error ? error.name : "unknown");
      return {
        ok: false as const,
        error: "The advisor could not be reached. The server may be temporarily unreachable. (Server)",
      };
    }
  });

function parsePatch(raw: string): Partial<MemoryProfile> | null {
  const trimmed = raw.trim().replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(trimmed.slice(start, end + 1)) as Record<string, unknown>;
    const text = (key: string) => (typeof value[key] === "string" ? (value[key] as string) : "");
    const women = Array.isArray(value.women)
      ? value.women.flatMap((item) => {
          if (!item || typeof item !== "object") return [];
          const row = item as Record<string, unknown>;
          if (typeof row.name !== "string" || !row.name.trim()) return [];
          return [{ id: "", name: row.name, details: typeof row.details === "string" ? row.details : "" }];
        })
      : [];
    return {
      name: text("name"),
      age: text("age"),
      location: text("location"),
      faith: text("faith"),
      career: text("career"),
      pets: text("pets"),
      notes: text("notes"),
      women,
    };
  } catch {
    return null;
  }
}

export const extractMemory = createServerFn({ method: "POST" })
  .middleware([advisorMiddleware])
  .validator((input: unknown) => {
    const parsed = extractSchema.safeParse(input);
    if (!parsed.success) throw new Error("Memory update skipped.");
    return parsed.data;
  })
  .handler(async ({ data }) => {
    try {
      const { complete } = await import("./advisor-chat.server");
      const result = await complete(
        [
          {
            role: "system",
            content:
              'You maintain a private factual profile for a men\'s dating advisor. Extract ONLY facts the man himself stated. Never invent. Never store advice. Return JSON only with this shape: {"name":"","age":"","location":"","faith":"","career":"","pets":"","notes":"","women":[{"name":"","details":""}]}. notes is a cumulative factual summary under 400 characters, merging the prior notes with new facts. women includes only women he actually discussed; details is one factual line (how they met, status, what he reported). Use empty strings for unknowns. No profanity.',
          },
          {
            role: "user",
            content: `Current profile:\n${data.memory}\n\nLatest user message:\n${maskProfanity(data.userText)}\n\nAdvisor reply (context only, do not treat it as his biography):\n${maskProfanity(data.assistantText).slice(0, 1500)}`,
          },
        ],
        420, "memory", AbortSignal.timeout(30_000),
      );
      if (!result.ok) return "reason" in result ? result : { ok: false as const };
      const patch = parsePatch(result.text);
      if (!patch) return { ok: false as const };
      return { ok: true as const, patch };
    } catch {
      console.error("advisor memory failed");
      return { ok: false as const };
    }
  });

export const speakReply = createServerFn({ method: "POST" })
  .middleware([advisorMiddleware])
  .validator((input: unknown) => {
    const parsed = speakSchema.safeParse(input);
    if (!parsed.success) throw new Error("Nothing to read.");
    return parsed.data;
  })
  .handler(async ({ data }) => {
    try {
      const apiKey = process.env.AI_GATEWAY_API_KEY?.trim();
      if (!apiKey) return { ok: false as const, error: "Voice is offline in this preview." };
      const model = process.env.AI_TTS_MODEL?.trim();
      if (!model) return { ok: false as const, error: "AI_TTS_MODEL is not configured." };
      if (advisorCapacity.check("speech", model)) return { ok: false as const, error: "Voice is busy. Try again in a minute." };
      const text = maskProfanity(data.text).slice(0, 1400);
      const res = await fetch("https://ai-gateway.vercel.sh/v4/ai/speech-model", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Gateway v4 speech uses the AI SDK protocol, unlike Chat Completions.
          "ai-gateway-protocol-version": "0.0.1",
          "ai-speech-model-specification-version": "4",
          "ai-model-id": model,
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ text, voice: "alloy" }),
        signal: AbortSignal.timeout(30_000),
      });

      if (!res.ok) {
        if (res.status === 429) advisorCapacity.throttle("speech", model, res.headers);
        const body = await res.json().catch(() => null);
        // Provider messages can echo private text. Only log diagnostic identifiers.
        console.error("advisor tts failed", {
          status: res.status,
          model,
          type: body?.error?.type,
          code: body?.error?.code,
          requestId: res.headers.get("x-vercel-id"),
        });
        return { ok: false as const, error: "Read-aloud failed." };
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const body = (await res.json()) as { audio?: string };
        if (!body.audio) return { ok: false as const, error: "Read-aloud failed." };
        return { ok: true as const, audioBase64: body.audio, mime: "audio/mpeg" };
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!bytes.length) return { ok: false as const, error: "Read-aloud failed." };
      return { ok: true as const, audioBase64: bytesToBase64(bytes), mime: contentType || "audio/mpeg" };
    } catch (error) {
      console.error("advisor tts failed", error);
      return { ok: false as const, error: "Read-aloud failed." };
    }
  });

export const transcribeAudio = createServerFn({ method: "POST" })
  .middleware([advisorMiddleware])
  .validator((input: unknown) => {
    const parsed = transcribeSchema.safeParse(input);
    if (!parsed.success) throw new Error("That recording could not be sent.");
    return parsed.data;
  })
  .handler(async ({ data }) => {
    const apiKey = process.env.AI_GATEWAY_API_KEY?.trim();
    const model = process.env.AI_STT_MODEL?.trim();
    if (!apiKey || !model) return { ok: false as const, error: "Dictation is not configured." };
    if (advisorCapacity.check("transcription", model)) return { ok: false as const, error: "Transcription is busy. Check your draft." };
    const started = Date.now();
    // Only timing and outcome. Never log the recording, transcript or response body.
    const timing = () => ({
      audioMs: Math.round((data.audioBase64.length * 0.75 - 44) / 32),
      elapsedMs: Date.now() - started,
    });
    try {
      const response = await fetch("https://ai-gateway.vercel.sh/v4/ai/transcription-model", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + apiKey,
          "ai-gateway-protocol-version": "0.0.1",
          "ai-transcription-model-specification-version": "4",
          "ai-model-id": model,
        },
        body: JSON.stringify({ audio: data.audioBase64, mediaType: "audio/wav" }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        if (response.status === 429) advisorCapacity.throttle("transcription", model, response.headers);
        console.error("advisor transcription failed", response.status, response.headers.get("x-vercel-id"), timing());
        return { ok: false as const, error: "Transcription failed. Check your draft before sending." };
      }
      const body = (await response.json()) as { text?: string };
      const text = body.text?.trim();
      if (!text) {
        console.warn("advisor transcription empty", timing());
        return { ok: false as const, reason: "no-speech" as const, error: "No speech was recognized." };
      }
      return { ok: true as const, text: maskProfanity(text) };
    } catch {
      console.error("advisor transcription unavailable", timing());
      return { ok: false as const, error: "Transcription could not be reached. Check your draft." };
    }
  });
