import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { encodeSpeech, microphonePlan, SpeechBuffer } from "./dictation";
import { holdSpeech } from "./ttsService";

type Transcribe = (audioBase64: string) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;

type Session = {
  context: AudioContext;
  stream?: MediaStream;
  processor?: AudioWorkletNode;
  buffer: SpeechBuffer;
  pending: Promise<void>;
  stopping: boolean;
  failed: boolean;
  heard: boolean;
  startTimer?: number;
  drained?: () => void;
};

function microphoneSettings(processing: boolean): MediaTrackConstraints {
  return {
    channelCount: 1,
    echoCancellation: processing,
    noiseSuppression: processing,
    autoGainControl: processing,
  };
}

function releaseMic(session: Session) {
  window.clearTimeout(session.startTimer);
  for (const track of session.stream?.getTracks() ?? []) {
    track.onended = null;
    track.stop();
  }
  session.stream = undefined;
}

export function useVoiceCapture(
  writeBox: (full: string) => void,
  readBox: () => string,
  transcribe: Transcribe,
) {
  const current = useRef<Session | null>(null);
  const processing = useRef<boolean | undefined>(undefined);
  const [phase, setPhase] = useState<"idle" | "starting" | "listening" | "finishing">("idle");
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);
  const [micError, setMicError] = useState("");

  const cancel = useCallback(() => {
    const session = current.current;
    if (!session) return;
    current.current = null;
    releaseMic(session);
    session.drained?.();
    if (session.processor) {
      session.processor.port.close();
      session.processor.disconnect();
    }
    if (session.context.state !== "closed") void session.context.close();
    holdSpeech(false);
    setAnalyser(null);
    setPhase("idle");
  }, []);

  useEffect(() => {
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, [cancel]);

  function enqueue(session: Session, frames?: Int16Array[]) {
    if (!frames || current.current !== session) return;
    session.heard = true;
    // Keep results in speech order even if another phrase finishes while a
    // request is running. Read the latest draft so typed edits survive.
    session.pending = session.pending.then(async () => {
      if (current.current !== session) return;
      try {
        const result = await transcribe(encodeSpeech(frames));
        if (current.current !== session) return;
        if (result.ok) {
          const draft = readBox();
          const space = draft && !/\s$/.test(draft) ? " " : "";
          writeBox(draft + space + result.text.trim());
          return;
        }
        toast(result.error);
      } catch {
        if (current.current !== session) return;
        toast("Part of your dictation could not be transcribed. Check your draft.");
      }
      // Never automatically send an incomplete prompt.
      session.failed = true;
    });
  }

  async function stop(): Promise<boolean> {
    const session = current.current;
    if (!session || session.stopping) return false;
    session.stopping = true;
    releaseMic(session);
    const processor = session.processor;
    if (!processor) {
      cancel();
      return false;
    }
    setPhase("finishing");
    setAnalyser(null);
    // Drain the last partial frame. A suspended audio context cannot reply.
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(resolve, 250);
      session.drained = () => {
        window.clearTimeout(timer);
        resolve();
      };
      processor.port.postMessage("finish");
    });
    if (current.current !== session) return false;
    processor.port.close();
    if (session.context.state !== "closed") void session.context.close();
    enqueue(session, session.buffer.flush());
    await session.pending;
    if (current.current !== session) return false;
    if (!session.heard && !session.failed) {
      session.failed = true;
      // Some devices only honor audio settings when opening a new track.
      // Change them on the user's next tap, never reopen the mic on a pause.
      processing.current = !processing.current;
      setMicError(
        `No speech detected. ${session.buffer.inputSummary} Tap the mic to retry with audio filters ${processing.current ? "on" : "off"}.`,
      );
    }
    cancel();
    return !session.failed;
  }

  async function start(stopPlayback?: () => void) {
    if (current.current) return;
    setMicError("");
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode) {
      setMicError("Dictation needs a supported browser and a secure connection.");
      return;
    }
    const { filters, retryOnSilence } = microphonePlan(navigator.userAgent, processing.current);
    processing.current = filters;

    let context: AudioContext;
    try {
      stopPlayback?.();
      context = new AudioContext();
    } catch {
      setMicError("Couldn’t start audio. Close other audio apps and tap the mic again.");
      return;
    }
    const session: Session = {
      context,
      buffer: new SpeechBuffer(),
      pending: Promise.resolve(),
      stopping: false,
      failed: false,
      heard: false,
    };
    current.current = session;
    setPhase("starting");

    const interrupted = () => {
      if (current.current !== session || session.stopping) return;
      session.failed = true;
      toast("Microphone interrupted. Check your draft before sending.");
      void stop();
    };
    // A permission prompt or device request may never settle. Stop waiting
    // after 30s and discard any stream that arrives after cancellation.
    function timeOut() {
      if (current.current !== session || session.stopping) return;
      const opened = Boolean(session.stream);
      cancel();
      setMicError(opened
        ? "The microphone opened but no audio arrived. Tap the mic to retry."
        : "The microphone didn’t open. Check site permissions and tap the mic again.");
    }
    let processorFailed = false;
    try {
      holdSpeech(true);
      session.startTimer = window.setTimeout(timeOut, 30000);
      // Resume inside the tap gesture, before awaiting the permission dialog.
      const ready = Promise.all([
        context.resume(),
        context.audioWorklet.addModule("/dictation-processor.js").catch((error) => {
          processorFailed = true;
          throw error;
        }),
      ]);
      const microphone = navigator.mediaDevices
        .getUserMedia({ audio: microphoneSettings(filters) })
        .then((stream) => {
          if (current.current !== session) {
            stream.getTracks().forEach((track) => track.stop());
            return;
          }
          session.stream = stream;
          window.clearTimeout(session.startTimer);
          session.startTimer = window.setTimeout(timeOut, 10000);
          for (const track of stream.getAudioTracks()) track.onended = interrupted;
        });
      await Promise.all([ready, microphone]);
      if (current.current !== session || !session.stream) return;

      const source = context.createMediaStreamSource(session.stream);
      const meter = context.createAnalyser();
      meter.fftSize = 256;
      meter.minDecibels = -110;
      meter.smoothingTimeConstant = 0.5;
      // Downmix multi-channel microphones before the worklet reads channel 0.
      const processor = new AudioWorkletNode(context, "dictation", {
        channelCount: 1,
        channelCountMode: "explicit",
        outputChannelCount: [1],
      });
      session.processor = processor;
      processor.onprocessorerror = interrupted;
      processor.port.onmessage = ({ data }: MessageEvent<Int16Array | null>) => {
        if (current.current !== session) return;
        if (data === null) {
          session.drained?.();
          return;
        }
        // Permission can arrive before the audio hardware is actually ready.
        if (session.startTimer !== undefined && !session.stopping) {
          window.clearTimeout(session.startTimer);
          session.startTimer = undefined;
          setAnalyser(meter);
          setPhase("listening");
        }
        enqueue(session, session.buffer.push(data));
        if (!session.stopping && retryOnSilence && session.buffer.shouldRetryInput) {
          // Try the opposite settings once without reopening the microphone.
          const track = session.stream?.getAudioTracks()[0];
          void track?.applyConstraints?.(microphoneSettings(!filters)).catch(() => {
            // Unsupported changes leave the original track in use.
          });
        }
      };
      source.connect(meter);
      meter.connect(processor);
      // Keep the graph rendering on mobile without playing the mic back.
      const silent = context.createGain();
      silent.gain.value = 0;
      processor.connect(silent);
      silent.connect(context.destination);
    } catch (error) {
      if (current.current !== session) return;
      cancel();
      const reason = error instanceof DOMException ? error.name : "";
      if (processorFailed) {
        setMicError("Couldn’t load dictation. Refresh the page and try again.");
      } else if (reason === "NotAllowedError") {
        setMicError("Microphone access is blocked. Allow access for this site and tap the mic again.");
      } else if (reason === "NotReadableError" || reason === "NotFoundError") {
        setMicError("The microphone is unavailable. Close other recording apps and try again.");
      } else {
        setMicError("Audio capture didn’t start. Tap the mic to retry.");
      }
    }
  }

  return {
    listening: phase === "listening" || phase === "starting",
    starting: phase === "starting",
    transcribing: phase === "finishing",
    micError,
    dismissError: () => setMicError(""),
    analyser,
    active: () => current.current !== null,
    start,
    stop,
    cancel,
  };
}
