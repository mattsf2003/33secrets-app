import { chunkForSpeech, speakText, speechIsHeld, stopSpeaking } from "@/lib/ttsService";

type AudioResult = { ok: true; audioBase64: string; mime: string } | { ok: false; error?: string };

const SILENT_WAV =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";

let token = 0;
let player: HTMLAudioElement | null = null;
const objectUrls: string[] = [];

function releaseUrls() {
  while (objectUrls.length) {
    const url = objectUrls.pop();
    if (url) URL.revokeObjectURL(url);
  }
}

export function stopReading() {
  token += 1;
  if (player) {
    player.onended = null;
    player.onerror = null;
    player.pause();
    player.removeAttribute("src");
    player.load();
  }
  releaseUrls();
  stopSpeaking();
}

function toBlob(base64: string, mime: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new Blob([bytes], { type: mime || "audio/mpeg" });
}

function unlock(audio: HTMLAudioElement) {
  audio.preload = "auto";
  audio.onended = null;
  audio.onerror = null;
  audio.src = SILENT_WAV;
  const started = audio.play();
  if (!started) return;
  void started
    .then(() => {
      if (audio.src.startsWith("data:audio/wav")) audio.pause();
    })
    .catch(() => undefined);
}

export async function readAloud(
  text: string,
  fetchAudio: (chunk: string) => Promise<AudioResult>,
  onEnd: () => void,
): Promise<void> {
  stopReading();
  const mine = token;
  const chunks = chunkForSpeech(text, 720);
  if (!chunks.length) {
    onEnd();
    return;
  }

  if (!player) player = new Audio();
  const audio = player;
  unlock(audio);

  const cache = new Map<number, AudioResult>();
  const inflight = new Map<number, Promise<AudioResult>>();

  const load = (index: number) => {
    const existing = inflight.get(index);
    if (existing) return existing;
    const job = fetchAudio(chunks[index]).catch(() => ({ ok: false as const }));
    inflight.set(index, job);
    void job.then((result) => {
      inflight.delete(index);
      cache.set(index, result);
    });
    return job;
  };

  const fallback = (from: number) => {
    if (mine !== token || speechIsHeld()) return;
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    const rest = chunks.slice(from).join(" ");
    if (!rest || !speakText(rest, onEnd)) onEnd();
  };

  const playAt = async (index: number) => {
    if (mine !== token || speechIsHeld()) return;
    if (index >= chunks.length) {
      onEnd();
      return;
    }
    const result = cache.get(index) ?? (await load(index));
    if (mine !== token || speechIsHeld()) return;
    if (!result.ok) {
      fallback(index);
      return;
    }
    const url = URL.createObjectURL(toBlob(result.audioBase64, result.mime));
    objectUrls.push(url);
    audio.onended = null;
    audio.onerror = null;
    audio.src = url;
    await Promise.resolve();
    if (mine !== token || speechIsHeld()) return;
    audio.onended = () => {
      if (mine !== token || speechIsHeld()) return;
      void playAt(index + 1);
    };
    audio.onerror = () => {
      if (mine !== token || speechIsHeld()) return;
      if (audio.error?.code === MediaError.MEDIA_ERR_ABORTED) return;
      fallback(index);
    };
    try {
      await audio.play();
      // Prefetch during playback, after we know the current request worked.
      if (mine === token && !speechIsHeld() && index + 1 < chunks.length) {
        void load(index + 1);
      }
    } catch {
      fallback(index);
    }
  };

  await playAt(0);
}
