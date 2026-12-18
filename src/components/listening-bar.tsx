import { useEffect, useRef } from "react";
import { Square } from "lucide-react";

const BARS = 16;

export function ListeningBar({
  analyser,
  starting,
  transcribing,
  onStop,
}: {
  analyser: AnalyserNode | null;
  starting: boolean;
  transcribing: boolean;
  onStop: () => void;
}) {
  const barsRef = useRef<Array<HTMLSpanElement | null>>([]);

  useEffect(() => {
    if (!analyser) return;
    let frame = 0;
    const data = new Uint8Array(analyser.frequencyBinCount);
    const tick = () => {
      analyser.getByteFrequencyData(data);
      const step = Math.max(1, Math.floor(data.length / BARS));
      const nodes = barsRef.current;
      for (let index = 0; index < BARS; index += 1) {
        // Averaging across silent frequencies can hide a quiet voice.
        let peak = 0;
        for (let offset = 0; offset < step; offset += 1) {
          peak = Math.max(peak, data[index * step + offset] ?? 0);
        }
        const level = Math.max(0.12, peak / 255);
        const bar = nodes[index];
        if (bar) bar.style.transform = `scaleY(${level})`;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [analyser]);

  return (
    <div className="mb-2 rounded-2xl border border-gold/50 bg-canvas/80 px-3 py-2">
      <div className="flex items-center gap-3">
        <span className="listen-dot" aria-hidden="true" />
        <p role="status" className="brand-title text-xs text-white">
          {starting ? "STARTING..." : transcribing ? "TRANSCRIBING..." : "LISTENING..."}
        </p>
        <div
          className={
            analyser
              ? "flex h-8 min-w-0 flex-1 items-center justify-end gap-1"
              : "listen-eq flex h-8 min-w-0 flex-1 items-center justify-end gap-1"
          }
          aria-hidden="true"
        >
          {Array.from({ length: BARS }, (_, index) => (
            <span
              key={index}
              ref={(node) => {
                barsRef.current[index] = node;
              }}
              className={index % 4 === 0 ? "listen-bar listen-bar-crimson" : "listen-bar"}
            />
          ))}
        </div>
        {!transcribing && (
          <button type="button" className="listen-stop" aria-label="Stop dictation" onClick={onStop}>
            <Square className="size-4 fill-white" strokeWidth={0} />
          </button>
        )}
      </div>
    </div>
  );
}
