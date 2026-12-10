import { inflateSync, unzipSync } from "fflate";

export const MAX_ATTACHMENTS = 10;
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_VIDEO_SECONDS = 30;

export type Attachment = {
  id: string;
  name: string;
  kind: "image" | "doc" | "video";
  preview?: string;
  image?: string;
  text?: string;
  frames?: string[];
  frameTimes?: number[];
  durationSec?: number;
};

const ACCEPT_HINT =
  "Use a photo, a PDF, DOCX, TXT, MD, CSV, or a short MP4, MOV, or WebM.";

function decodeXml(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16)))
    .replace(/"/g, '"')
    .replace(/'/g, "'")
    .replace(/</g, "<")
    .replace(/>/g, ">")
    .replace(/&/g, "&");
}

export function extractDocxText(bytes: Uint8Array): string {
  const files = unzipSync(bytes);
  const doc = files["word/document.xml"];
  if (!doc) return "";
  const xml = new TextDecoder().decode(doc);
  const text = decodeXml(
    xml
      .replace(/<w:p[^>]*\/>/g, "\n")
      .replace(/<\/w:p>/g, "\n")
      .replace(/<w:tab\/>/g, "\t")
      .replace(/<w:br\/>/g, "\n")
      .replace(/<[^>]+>/g, ""),
  );
  return text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function unescapePdf(value: string): string {
  return value.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (match, token: string) => {
    if (token === "n") return "\n";
    if (token === "r") return "\r";
    if (token === "t") return "\t";
    if (token === "b") return "\b";
    if (token === "f") return "\f";
    if (token === "(" || token === ")" || token === "\\") return token;
    return String.fromCharCode(parseInt(token, 8));
  });
}

function pdfLiterals(source: string): string {
  if (!/Tj|TJ|'|"/.test(source)) return "";
  const bits: string[] = [];
  const pattern = /\((?:\\.|[^\\)]){0,8000}\)/g;
  for (const match of source.matchAll(pattern)) {
    const text = unescapePdf(match[0].slice(1, -1)).trim();
    if (text) bits.push(text);
  }
  return bits.join(" ");
}

function trimStream(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  while (end > 0 && (bytes[end - 1] === 10 || bytes[end - 1] === 13 || bytes[end - 1] === 32)) end -= 1;
  return bytes.subarray(0, end);
}

export function extractPdfText(bytes: Uint8Array): string {
  const latin = new TextDecoder("latin1");
  const raw = latin.decode(bytes);
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < raw.length) {
    const marker = raw.indexOf("stream", cursor);
    if (marker < 0) break;
    let dataStart = marker + 6;
    if (raw.charCodeAt(dataStart) === 13) dataStart += 1;
    if (raw.charCodeAt(dataStart) === 10) dataStart += 1;
    const dataEnd = raw.indexOf("endstream", dataStart);
    if (dataEnd < 0) break;
    const header = raw.slice(Math.max(0, marker - 240), marker);
    const slice = trimStream(bytes.subarray(dataStart, dataEnd));
    let decoded = slice;
    if (/FlateDecode/.test(header)) {
      try {
        decoded = inflateSync(slice);
      } catch {
        try {
          decoded = inflateSync(slice.subarray(0, Math.max(0, slice.length - 1)));
        } catch {
          decoded = slice;
        }
      }
    }
    const text = pdfLiterals(latin.decode(decoded));
    if (text) parts.push(text);
    cursor = dataEnd + 9;
  }
  const loose = pdfLiterals(raw);
  const joined = (parts.length ? parts : loose ? [loose] : []).join("\n");
  return joined.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function kindOf(file: File): Attachment["kind"] | "reject" | null {
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  if (type.startsWith("image/") || /\.(png|jpe?g|webp|gif|heic|heif)$/.test(name)) return "image";
  if (type.startsWith("video/") || /\.(mp4|mov|webm|m4v)$/.test(name)) return "video";
  if (type.includes("pdf") || name.endsWith(".pdf")) return "doc";
  if (name.endsWith(".docx") || type.includes("wordprocessingml")) return "doc";
  if (type.startsWith("text/") || /\.(txt|md|markdown|csv|rtf)$/.test(name)) return "doc";
  if (name.endsWith(".doc")) return "reject";
  return null;
}

function paintCanvas(source: CanvasImageSource, width: number, height: number, edge = 1280, quality = 0.8): string {
  const scale = Math.min(1, edge / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("image");
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", quality);
}

async function compressImage(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image"));
      el.src = url;
    });
    let edge = 1280;
    let quality = 0.8;
    let dataUrl = paintCanvas(image, image.width, image.height, edge, quality);
    while (dataUrl.length > 180_000 && (quality > 0.5 || edge > 720)) {
      if (quality > 0.5) quality = Math.round((quality - 0.1) * 10) / 10;
      else edge = Math.round(edge * 0.8);
      dataUrl = paintCanvas(image, image.width, image.height, edge, quality);
    }
    if (dataUrl.length > 380_000) throw new Error("large");
    return dataUrl;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function seek(video: HTMLVideoElement, time: number): Promise<void> {
  const target = Math.min(Math.max(time, 0), Math.max(video.duration - 0.05, 0));
  if (Math.abs(video.currentTime - target) < 0.04) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (ok: boolean) => {
      window.clearTimeout(timer);
      video.removeEventListener("seeked", onSeek);
      video.removeEventListener("error", onError);
      if (ok) resolve();
      else reject(new Error("video"));
    };
    const onSeek = () => finish(true);
    const onError = () => finish(false);
    const timer = window.setTimeout(() => finish(false), 4000);
    video.addEventListener("seeked", onSeek);
    video.addEventListener("error", onError);
    video.currentTime = target;
  });
}

async function sampleVideo(file: File): Promise<{ frames: string[]; frameTimes: number[]; durationSec: number }> {
  if (file.size > MAX_VIDEO_BYTES) throw new Error("size");
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.setAttribute("playsinline", "");
  video.style.cssText = "position:fixed;left:-9999px;width:4px;height:4px;opacity:0";
  document.body.appendChild(video);
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("video"));
      video.src = url;
    });
    if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error("video");
    if (video.duration > MAX_VIDEO_SECONDS + 0.4) throw new Error("length");
    const count = 8;
    const frames: string[] = [];
    const frameTimes: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const time = (video.duration * (index + 0.5)) / count;
      await seek(video, time);
      frames.push(paintCanvas(video, video.videoWidth || 640, video.videoHeight || 360, 960, 0.68));
      frameTimes.push(Math.round(time * 10) / 10);
    }
    return { frames, frameTimes, durationSec: Math.round(video.duration) };
  } finally {
    video.removeAttribute("src");
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
  }
}

function readAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("empty"));
    reader.readAsText(file);
  });
}

function stripRtf(raw: string): string {
  return raw
    .replace(/\\'[0-9a-f]{2}/gi, (hex) => String.fromCharCode(parseInt(hex.slice(2), 16)))
    .replace(/\\par[d]?/gi, "\n")
    .replace(/\\[a-z]+-?\d* ?/gi, "")
    .replace(/[{}]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

async function extractDocxWithMammoth(bytes: Uint8Array): Promise<string> {
  const mammoth = await import("mammoth");
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const result = await mammoth.extractRawText({ arrayBuffer: buffer });
  return result.value.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function extractPdfWithPdfjs(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist");
  if (!pdfjs.GlobalWorkerOptions.workerSrc) {
    const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  }
  const task = pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: true });
  const doc = await task.promise;
  const pages: string[] = [];
  const limit = Math.min(doc.numPages, 30);
  for (let pageNumber = 1; pageNumber <= limit; pageNumber += 1) {
    const page = await doc.getPage(pageNumber);
    const content = await page.getTextContent();
    const line = content.items
      .map((item) => ("str" in item && typeof item.str === "string" ? item.str : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (line) pages.push(line);
  }
  await doc.cleanup();
  return pages.join("\n").trim();
}

async function readDocument(file: File): Promise<string> {
  const name = file.name.toLowerCase();
  if (name.endsWith(".docx") || file.type.includes("wordprocessingml")) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text = "";
    try {
      text = await extractDocxWithMammoth(bytes);
    } catch {
      text = "";
    }
    if (!text) text = extractDocxText(bytes);
    if (!text) throw new Error("empty");
    return text.slice(0, 20000);
  }
  if (name.endsWith(".pdf") || file.type.includes("pdf")) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text = "";
    try {
      text = await extractPdfWithPdfjs(bytes);
    } catch {
      text = "";
    }
    if (!text) text = extractPdfText(bytes);
    if (!text) throw new Error("empty");
    return text.slice(0, 20000);
  }
  const raw = (await readAsText(file)).replace(/\u0000/g, "");
  const text = name.endsWith(".rtf") ? stripRtf(raw) : raw.trim();
  if (!text) throw new Error("empty");
  return text.slice(0, 20000);
}

export function formatDuration(seconds: number | undefined): string {
  if (!seconds || seconds < 1) return "0:01";
  const mins = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${mins}:${rest.toString().padStart(2, "0")}`;
}

export function attachmentLabel(items: Attachment[]): string | undefined {
  if (!items.length) return undefined;
  return `${items.length} file${items.length === 1 ? "" : "s"}`;
}

export function photoUrls(items: Attachment[]): string[] {
  return items.flatMap((item) => (item.kind === "image" && item.image ? [item.image] : []));
}

export function visionUrls(items: Attachment[]): string[] {
  const photos = photoUrls(items);
  const frames = items.flatMap((item) => (item.kind === "video" ? (item.frames ?? []) : []));
  return [...photos, ...frames].slice(0, 16);
}

export function composeModelText(text: string, items: Attachment[]): string {
  const parts: string[] = [];
  const typed = text.trim();
  if (typed) parts.push(typed);
  for (const item of items) {
    if (item.kind === "doc" && item.text) {
      parts.push(`[Document: ${item.name}]\n${item.text.slice(0, 12000)}`);
    }
    if (item.kind === "video") {
      const marks = (item.frameTimes ?? []).map((time) => formatDuration(time)).join(", ");
      const frames = item.frames?.length ?? 0;
      parts.push(
        `[Short video: ${item.name}, ${formatDuration(item.durationSec)}. ${frames} timestamped key frames${marks ? ` at ${marks}` : ""} are attached in order for a visual read.]`,
      );
    }
  }
  if (!parts.length && items.some((item) => item.kind === "image")) {
    parts.push("Read these photos and tell me what to do next.");
  }
  return parts.join("\n\n").slice(0, 28000);
}

export function filesFromLegacy(messageId: string, images: string[] | undefined): Attachment[] {
  return (images ?? []).map((image, index) => ({
    id: `${messageId}-img-${index}`,
    name: `Photo ${index + 1}`,
    kind: "image" as const,
    image,
    preview: image,
  }));
}

export async function ingestFiles(list: File[]): Promise<{ items: Attachment[]; notices: string[] }> {
  const items: Attachment[] = [];
  const notices: string[] = [];
  for (const file of list) {
    const kind = kindOf(file);
    if (kind === "reject") {
      notices.push("Old .doc files need to be saved as DOCX or PDF.");
      continue;
    }
    if (!kind) {
      notices.push(ACCEPT_HINT);
      continue;
    }
    try {
      if (kind === "image") {
        const image = await compressImage(file);
        items.push({
          id: crypto.randomUUID(),
          name: file.name || "Photo",
          kind,
          image,
          preview: image,
        });
        continue;
      }
      if (kind === "video") {
        const clip = await sampleVideo(file);
        items.push({
          id: crypto.randomUUID(),
          name: file.name || "Clip",
          kind,
          preview: clip.frames[0],
          frames: clip.frames,
          frameTimes: clip.frameTimes,
          durationSec: clip.durationSec,
        });
        continue;
      }
      const text = await readDocument(file);
      items.push({
        id: crypto.randomUUID(),
        name: file.name || "Document",
        kind,
        text,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (reason === "size") notices.push("Videos must be 25MB or smaller.");
      else if (reason === "length") notices.push("That clip is over 30 seconds. Trim it and try again.");
      else if (/\.heic$|\.heif$/i.test(file.name)) notices.push("This browser cannot read HEIC. Export it as JPG.");
      else notices.push(`${file.name || "That file"} could not be read.`);
    }
  }
  return { items, notices: [...new Set(notices)] };
}
