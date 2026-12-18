import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { encodeSpeech, SpeechBuffer } from "./dictation";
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
  const [phase, setPhase] = useState<"idle" | "starting" | "listening" | "finishing">("idle");
  const [analyser, setAnalyser] = useState<AnalyserNode | null>(null);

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
      toast(
        session.buffer.hasSignal
          ? "No clear speech detected. Try speaking closer to the microphone."
          : "No microphone signal. Check mic access, disconnect Bluetooth audio and close other recording apps.",
      );
    }
    cancel();
    return !session.failed;
  }

  async function start() {
    if (current.current) return;
    if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext || !window.AudioWorkletNode) {
      toast("Dictation needs a supported browser and a secure connection.");
      return;
    }

    let context: AudioContext;
    try {
      context = new AudioContext();
    } catch {
      toast("Audio capture is unavailable on this device.");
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
    holdSpeech(true);
    setPhase("starting");

    const interrupted = () => {
      if (current.current !== session || session.stopping) return;
      session.failed = true;
      toast("Microphone interrupted. Check your draft before sending.");
      void stop();
    };
    try {
      // Resume inside the tap gesture, before awaiting the permission dialog.
      const ready = Promise.all([
        context.resume(),
        context.audioWorklet.addModule("/dictation-processor.js"),
      ]);
      const microphone = navigator.mediaDevices
        .getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        })
        .then((stream) => {
          if (current.current !== session) {
            stream.getTracks().forEach((track) => track.stop());
            return;
          }
          session.stream = stream;
          session.startTimer = window.setTimeout(() => {
            if (current.current !== session || session.stopping) return;
            cancel();
            toast("No audio received. Check your microphone and try again.");
          }, 10000);
          for (const track of stream.getAudioTracks()) track.onended = interrupted;
        });
      await Promise.all([ready, microphone]);
      if (current.current !== session || !session.stream) return;

      const source = context.createMediaStreamSource(session.stream);
      const meter = context.createAnalyser();
      meter.fftSize = 256;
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
        if (!session.stopping && session.buffer.shouldRetryInput) {
          // Try the same live track without voice processing once, only if
          // every sample since startup was zero. Never cycle mic permission.
          const track = session.stream?.getAudioTracks()[0];
          void track?.applyConstraints?.({
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          }).catch(() => {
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
      toast(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "Microphone permission is blocked."
          : "The microphone did not start. Check your input device and try again.",
      );
    }
  }

  return {
    listening: phase === "listening" || phase === "starting",
    starting: phase === "starting",
    transcribing: phase === "finishing",
    analyser,
    active: () => current.current !== null,
    start,
    stop,
    cancel,
  };
}
