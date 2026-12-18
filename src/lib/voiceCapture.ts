import { useCallback, useEffect, useRef, useState } from "react";
import { microphonePlan } from "./dictation";
import { DictationSession, type Transcribe } from "./dictation-session";
import { holdSpeech } from "./ttsService";

type Session = {
  context: AudioContext;
  stream?: MediaStream;
  processor?: AudioWorkletNode;
  dictation: DictationSession;
  stopping: boolean;
  interrupted: boolean;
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
    session.dictation.cancel();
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

  const discard = useCallback(() => {
    cancel();
    setMicError("");
  }, [cancel]);

  useEffect(() => {
    window.addEventListener("pagehide", cancel);
    return () => {
      window.removeEventListener("pagehide", cancel);
      cancel();
    };
  }, [cancel]);

  async function stop(): Promise<boolean> {
    const session = current.current;
    if (!session || session.stopping) return false;
    session.stopping = true;
    releaseMic(session);
    const processor = session.processor;
    if (!processor) {
      if (session.interrupted) setMicError("Microphone interrupted. Tap Dictate to retry.");
      cancel();
      return false;
    }
    setPhase("finishing");
    setAnalyser(null);
    // Drain the last partial frame. A suspended audio context cannot reply.
    await new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => {
        session.interrupted = true;
        resolve();
      }, 1000);
      session.drained = () => {
        window.clearTimeout(timer);
        resolve();
      };
      processor.port.postMessage("finish");
    });
    if (current.current !== session) return false;
    processor.port.onmessage = null;
    if (session.context.state !== "closed") void session.context.close();
    const result = await session.dictation.finish();
    if (current.current !== session) return false;
    if (session.interrupted) {
      setMicError("Microphone interrupted. Check your draft before sending.");
    } else if (result.status === "review") {
      setMicError(result.message);
    } else if (result.status === "silent") {
      // Some devices only honor audio settings when opening a new track.
      // Change them on the user's next tap, never reopen the mic on a pause.
      processing.current = !processing.current;
      setMicError(
        `No speech detected. ${session.dictation.buffer.inputSummary} Tap the mic to retry with audio filters ${processing.current ? "on" : "off"}.`,
      );
    }
    cancel();
    return !session.interrupted && result.status === "ready";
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
      dictation: new DictationSession(transcribe, (text) => {
        // Read when the result arrives so intervening typed edits survive.
        const draft = readBox();
        const space = draft && !/\s$/.test(draft) ? " " : "";
        writeBox(draft + space + text);
      }),
      stopping: false,
      interrupted: false,
    };
    current.current = session;
    setPhase("starting");

    const interrupted = () => {
      if (current.current !== session || session.stopping) return;
      session.interrupted = true;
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
        session.dictation.push(data);
        if (!session.stopping && retryOnSilence && session.dictation.buffer.shouldRetryInput) {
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
      const reason = error && typeof error === "object" && "name" in error ? error.name : "";
      if (processorFailed) {
        setMicError("Couldn’t load dictation. Refresh the page and try again.");
      } else if (reason === "NotAllowedError" || reason === "SecurityError") {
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
    cancel: discard,
  };
}
