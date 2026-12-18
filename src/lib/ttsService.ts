type SpeakListener = (active: boolean) => void;

const listeners = new Set<SpeakListener>();
const pinned: SpeechSynthesisUtterance[] = [];

let generation = 0;
let queue: string[] = [];
let active = false;
let finished: (() => void) | null = null;
let keepAlive = 0;

const FEMALE_HINT = /natural|neural|online|google us english|samantha|aria|jenny|ava|victoria|zira|susan|female|woman/i;
const MALE_HINT = /\b(male|david|mark|daniel|fred|alex|guy|tony|aaron|arthur|brian|christopher|eric|george|james|joey|justin|kevin|matthew|michael|oliver|ryan|thomas|william|andrew|davis|rishi|gordon)\b/i;

function notify(next: boolean) {
  active = next;
  listeners.forEach((listener) => listener(next));
}

export function subscribeSpeaking(listener: SpeakListener): () => void {
  listeners.add(listener);
  listener(active);
  return () => listeners.delete(listener);
}

export function stripSpeechMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*•]\s+/gm, "")
    .replace(/\*\*|__|~~/g, "")
    .replace(/(^|\s)\*(?=\S)|(?<=\S)\*(?=\s|$)/g, "$1")
    .replace(/[_#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function chunkForSpeech(raw: string, max = 230): string[] {
  const text = stripSpeechMarkdown(raw);
  if (!text) return [];
  const sentences = text.split(/(?<=[.!?])\s+/);
  const chunks: string[] = [];
  let buffer = "";
  const floor = Math.max(40, Math.floor(max * 0.35));

  const pushLong = (sentence: string) => {
    let rest = sentence.trim();
    while (rest.length > max) {
      let cut = rest.lastIndexOf(",", max);
      if (cut < floor) cut = rest.lastIndexOf(" ", max);
      if (cut < 12) cut = max;
      const piece = rest.slice(0, cut + 1).trim();
      if (piece) chunks.push(piece);
      rest = rest.slice(cut + 1).trim();
    }
    if (rest) chunks.push(rest);
  };

  for (const part of sentences) {
    const sentence = part.trim();
    if (!sentence) continue;
    if (sentence.length > max) {
      if (buffer) {
        chunks.push(buffer);
        buffer = "";
      }
      pushLong(sentence);
      continue;
    }
    const next = buffer ? `${buffer} ${sentence}` : sentence;
    if (next.length <= max) buffer = next;
    else {
      chunks.push(buffer);
      buffer = sentence;
    }
  }
  if (buffer) chunks.push(buffer);
  return chunks;
}

function rankVoice(voice: SpeechSynthesisVoice): number {
  const name = voice.name;
  const us = /en(-|_)US/i.test(voice.lang);
  const male = MALE_HINT.test(name) && !/female/i.test(name);
  if (male) return 20;
  if (/natural|neural/i.test(name) && us && /samantha|aria|jenny|ava|female|woman/i.test(name)) return 0;
  if (/natural|neural/i.test(name) && us) return 1;
  if (/online/i.test(name) && us) return 2;
  if (/google us english/i.test(name)) return 3;
  if (/samantha|aria|jenny|ava/i.test(name)) return 4;
  if (FEMALE_HINT.test(name) && us) return 5;
  if (FEMALE_HINT.test(name)) return 6;
  if (us) return 12;
  return 15;
}

function pickVoice(): SpeechSynthesisVoice | undefined {
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return undefined;
  return [...voices].sort((a, b) => rankVoice(a) - rankVoice(b))[0];
}

function waitForVoices(): Promise<void> {
  if (window.speechSynthesis.getVoices().length) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.speechSynthesis.removeEventListener("voiceschanged", done);
      resolve();
    };
    window.speechSynthesis.addEventListener("voiceschanged", done);
    window.speechSynthesis.getVoices();
    window.setTimeout(done, 800);
  });
}

function playNext(gen: number) {
  if (gen !== generation || speechHeld) return;
  const text = queue.shift();
  if (!text) {
    notify(false);
    window.clearInterval(keepAlive);
    const done = finished;
    finished = null;
    done?.();
    window.setTimeout(() => {
      if (!active) pinned.length = 0;
    }, 1500);
    return;
  }
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1;
  utterance.pitch = 1;
  const voice = pickVoice();
  if (voice) utterance.voice = voice;
  pinned.push(utterance);
  let settled = false;
  const advance = () => {
    if (settled || gen !== generation) return;
    settled = true;
    window.setTimeout(() => playNext(gen), 50);
  };
  utterance.onend = advance;
  utterance.onerror = (event) => {
    const reason = (event as SpeechSynthesisErrorEvent).error;
    if (reason === "interrupted" || reason === "canceled") {
      if (!speechHeld && gen === generation && window.speechSynthesis.paused) window.speechSynthesis.resume();
      return;
    }
    advance();
  };
  window.speechSynthesis.speak(utterance);
}

let speechHeld = false;

export function holdSpeech(hold: boolean) {
  speechHeld = hold;
  if (hold) stopSpeaking();
}

export function speechIsHeld(): boolean {
  return speechHeld;
}

export function stopSpeaking() {
  generation += 1;
  queue = [];
  finished = null;
  window.clearInterval(keepAlive);
  // Starting dictation must not depend on an idle or unavailable TTS engine.
  if (active && typeof window !== "undefined") {
    try {
      window.speechSynthesis?.cancel();
    } catch {
      // The generation change above already invalidated pending callbacks.
    }
  }
  notify(false);
}

export function speakText(text: string, onEnd?: () => void): boolean {
  if (speechHeld) return false;
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return false;
  const chunks = chunkForSpeech(text, 230);
  stopSpeaking();
  if (!chunks.length) return false;
  const gen = generation;
  queue = chunks;
  finished = onEnd ?? null;
  notify(true);
  window.clearInterval(keepAlive);
  keepAlive = window.setInterval(() => {
    if (speechHeld || !active || typeof window === "undefined") return;
    if (window.speechSynthesis.paused) window.speechSynthesis.resume();
  }, 5000);
  void waitForVoices().then(() => {
    if (gen !== generation) return;
    playNext(gen);
  });
  return true;
}
