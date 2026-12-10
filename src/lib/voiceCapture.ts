import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

type SpeechResult = {
  isFinal: boolean;
  0?: { transcript: string };
};

type SpeechEvent = {
  resultIndex: number;
  results: ArrayLike<SpeechResult>;
};

type SpeechErrorEvent = { error?: string };

type SpeechRec = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: SpeechEvent) => void) | null;
  onerror: ((event: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type Token = { raw: string; fold: string };

function recognitionCtor(): (new () => SpeechRec) | null {
  if (typeof window === "undefined") return null;
  const host = window as Window & {
    SpeechRecognition?: new () => SpeechRec;
    webkitSpeechRecognition?: new () => SpeechRec;
  };
  return host.SpeechRecognition || host.webkitSpeechRecognition || null;
}

function release(recog: SpeechRec | null) {
  if (!recog) return;
  recog.onresult = null;
  recog.onerror = null;
  recog.onend = null;
  try {
    recog.abort();
  } catch {
    try {
      recog.stop();
    } catch {
      /* Already stopped. */
    }
  }
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function tokenize(value: string): Token[] {
  return normalize(value)
    .split(" ")
    .filter(Boolean)
    .map((raw) => ({
      raw,
      fold: raw
        .toLowerCase()
        .replace(/['’]/g, "")
        .replace(/[^a-z0-9]/g, ""),
    }))
    .filter((token) => token.fold);
}

function joined(tokens: Token[]): string {
  return tokens.map((token) => token.fold).join(" ");
}

/**
 * Words in `incoming` that are not already the tail of `existing`.
 * A restarted Android session often replays the last sentence; that replay is dropped.
 * An extended phrase keeps only the new tail ("...leaving" + "...leaving now" => "now").
 */
export function novelTail(existing: string, incoming: string): string {
  const next = tokenize(incoming);
  if (!next.length) return "";
  const have = tokenize(existing);
  if (!have.length) return next.map((token) => token.raw).join(" ");

  const haveFold = joined(have);
  const nextFold = joined(next);
  if (!nextFold || haveFold === nextFold || haveFold.endsWith(` ${nextFold}`)) return "";

  const extraFrom = (count: number) => {
    const extra = next.slice(count);
    if (!extra.length) return "";
    const extraFold = joined(extra);
    if (!extraFold || extraFold === haveFold || haveFold.endsWith(` ${extraFold}`)) return "";
    if (extraFold.startsWith(`${haveFold} `)) return extraFrom(count + have.length);
    return extra.map((token) => token.raw).join(" ");
  };

  if (nextFold.startsWith(`${haveFold} `)) return extraFrom(have.length);

  const max = Math.min(have.length, next.length);
  for (let count = max; count >= 2; count -= 1) {
    if (joined(have.slice(-count)) === joined(next.slice(0, count))) return extraFrom(count);
  }

  if (next.length >= 3) {
    const tail = joined(have.slice(-32));
    const padded = ` ${tail} `;
    if (padded.includes(` ${nextFold} `)) return "";
  }

  return next.map((token) => token.raw).join(" ");
}

export function appendNovel(existing: string, incoming: string): string {
  const addition = novelTail(existing, incoming);
  if (!addition) return normalize(existing);
  return normalize(`${existing} ${addition}`);
}

function finalsOf(event: SpeechEvent): string {
  let merged = "";
  for (let index = 0; index < event.results.length; index += 1) {
    const row = event.results[index];
    if (!row?.isFinal) continue;
    merged = appendNovel(merged, row[0]?.transcript ?? "");
  }
  return merged;
}

function interimOf(event: SpeechEvent): string {
  let merged = "";
  const from = Number.isFinite(event.resultIndex) ? event.resultIndex : 0;
  for (let index = Math.max(0, from); index < event.results.length; index += 1) {
    const row = event.results[index];
    if (!row || row.isFinal) continue;
    merged = appendNovel(merged, row[0]?.transcript ?? "");
  }
  return merged;
}

function segmentedCapture(): boolean {
  return typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

export function useVoiceCapture(writeBox: (full: string) => void, readBox: () => string) {
  const [listening, setListening] = useState(false);
  const writeRef = useRef(writeBox);
  const readRef = useRef(readBox);
  const recogRef = useRef<SpeechRec | null>(null);
  const isManualListeningRef = useRef(false);
  const baseRef = useRef("");
  const committedTextRef = useRef("");
  const sessionFinalRef = useRef("");
  const currentInterimTextRef = useRef("");
  const restartTimerRef = useRef(0);
  const fallbackTimerRef = useRef(0);
  const delayRef = useRef(180);
  const segmentRef = useRef(0);
  const closedSegmentRef = useRef(0);
  const lastWrittenRef = useRef("");
  const warnedRef = useRef(false);
  writeRef.current = writeBox;
  readRef.current = readBox;

  const spokenNow = useCallback(
    () => appendNovel(appendNovel(committedTextRef.current, sessionFinalRef.current), currentInterimTextRef.current),
    [],
  );

  const publish = useCallback(() => {
    const full = normalize(`${baseRef.current} ${spokenNow()}`);
    if (full === lastWrittenRef.current) return;
    lastWrittenRef.current = full;
    writeRef.current(full);
  }, [spokenNow]);

  const clearRestart = useCallback(() => {
    if (restartTimerRef.current) window.clearTimeout(restartTimerRef.current);
    if (fallbackTimerRef.current) window.clearTimeout(fallbackTimerRef.current);
    restartTimerRef.current = 0;
    fallbackTimerRef.current = 0;
  }, []);

  const commitSession = useCallback(() => {
    committedTextRef.current = spokenNow();
    sessionFinalRef.current = "";
    currentInterimTextRef.current = "";
    publish();
  }, [publish, spokenNow]);

  const beginSegment = useCallback(() => {
    const recog = recogRef.current;
    if (!recog || !isManualListeningRef.current) return;
    if (restartTimerRef.current) return;
    commitSession();
    segmentRef.current += 1;
    const segment = segmentRef.current;
    sessionFinalRef.current = "";
    currentInterimTextRef.current = "";
    try {
      recog.start();
    } catch {
      if (closedSegmentRef.current === segment) return;
      closedSegmentRef.current = segment;
      delayRef.current = Math.min(900, delayRef.current + 220);
      restartTimerRef.current = window.setTimeout(() => {
        restartTimerRef.current = 0;
        if (isManualListeningRef.current) beginSegment();
      }, delayRef.current);
    }
  }, [commitSession]);

  const finishSegment = useCallback(
    (segment: number) => {
      if (!isManualListeningRef.current) return;
      if (closedSegmentRef.current === segment) return;
      closedSegmentRef.current = segment;
      if (fallbackTimerRef.current) {
        window.clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = 0;
      }
      commitSession();
      if (restartTimerRef.current) return;
      restartTimerRef.current = window.setTimeout(() => {
        restartTimerRef.current = 0;
        if (!isManualListeningRef.current) return;
        beginSegment();
      }, delayRef.current);
    },
    [beginSegment, commitSession],
  );

  const stop = useCallback(
    (_commit = true) => {
      isManualListeningRef.current = false;
      clearRestart();
      commitSession();
      const recog = recogRef.current;
      recogRef.current = null;
      release(recog);
      setListening(false);
    },
    [clearRestart, commitSession],
  );

  const onMicTap = useCallback(() => {
    if (isManualListeningRef.current) {
      stop(true);
      return;
    }
    const Ctor = recognitionCtor();
    if (!Ctor) {
      toast("Dictation needs a browser that supports speech recognition.");
      isManualListeningRef.current = false;
      setListening(false);
      return;
    }
    clearRestart();
    const prior = recogRef.current;
    recogRef.current = null;
    release(prior);
    baseRef.current = normalize(readRef.current());
    committedTextRef.current = "";
    sessionFinalRef.current = "";
    currentInterimTextRef.current = "";
    lastWrittenRef.current = baseRef.current;
    delayRef.current = 180;
    warnedRef.current = false;
    closedSegmentRef.current = 0;
    segmentRef.current = 1;
    const segment = segmentRef.current;
    const recog = new Ctor();
    recog.lang = "en-US";
    recog.interimResults = true;
    recog.continuous = !segmentedCapture();
    recog.onresult = (event) => {
      if (!isManualListeningRef.current || recogRef.current !== recog) return;
      delayRef.current = 180;
      sessionFinalRef.current = finalsOf(event);
      currentInterimTextRef.current = novelTail(
        appendNovel(committedTextRef.current, sessionFinalRef.current),
        interimOf(event),
      );
      publish();
    };
    recog.onerror = (event) => {
      if (recogRef.current !== recog || !isManualListeningRef.current) return;
      const code = event.error ?? "";
      if ((code === "not-allowed" || code === "service-not-allowed") && !warnedRef.current) {
        warnedRef.current = true;
        toast("Microphone permission is blocked.");
      }
      if (code === "aborted") return;
      if (fallbackTimerRef.current || closedSegmentRef.current === segmentRef.current) return;
      const openSegment = segmentRef.current;
      fallbackTimerRef.current = window.setTimeout(() => {
        fallbackTimerRef.current = 0;
        finishSegment(openSegment);
      }, 450);
    };
    recog.onend = () => {
      if (recogRef.current !== recog) return;
      finishSegment(segmentRef.current);
    };
    recogRef.current = recog;
    isManualListeningRef.current = true;
    setListening(true);
    try {
      recog.start();
    } catch {
      isManualListeningRef.current = false;
      recogRef.current = null;
      release(recog);
      setListening(false);
      toast("The microphone did not start. Try the dictation button again.");
    }
  }, [clearRestart, finishSegment, publish, stop]);

  useEffect(() => {
    return () => {
      isManualListeningRef.current = false;
      clearRestart();
      release(recogRef.current);
      recogRef.current = null;
    };
  }, [clearRestart]);

  return {
    listening,
    transcribing: false,
    analyser: null as AnalyserNode | null,
    energy: listening ? 0.85 : 0.2,
    onMicTap,
    stop,
    active: () => isManualListeningRef.current,
  };
}
