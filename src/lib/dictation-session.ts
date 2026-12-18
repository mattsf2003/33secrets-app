import { encodeSpeech, MAX_FRAMES, SpeechBuffer } from "./dictation.ts";

export type Transcribe = (audioBase64: string) => Promise<
  | { ok: true; text: string }
  | { ok: false; error: string; reason?: "no-speech" }
>;

// Hold short phrases together so a pause doesn't turn each fragment into a
// separate transcription. Longer dictations still update at phrase boundaries.
const BATCH_FRAMES = 600; // 12 seconds of retained audio, excluding long pauses

export class DictationSession {
  readonly buffer = new SpeechBuffer();
  private batch: Int16Array[] = [];
  private pending = Promise.resolve();
  private canceled = false;
  private finished = false;
  private receivedText = false;
  private emptyTranscript = false;
  private error = "";
  private readonly transcribe: Transcribe;
  private readonly append: (text: string) => void;

  constructor(transcribe: Transcribe, append: (text: string) => void) {
    this.transcribe = transcribe;
    this.append = append;
  }

  push(frame: Int16Array) {
    if (!this.finished && !this.canceled) this.add(this.buffer.push(frame));
  }

  private add(phrase?: Int16Array[]) {
    if (!phrase) return;
    if (this.batch.length + phrase.length > MAX_FRAMES) this.submit();
    this.batch.push(...phrase);
    if (this.batch.length >= BATCH_FRAMES) this.submit();
  }

  private submit() {
    if (!this.batch.length) return;
    const frames = this.batch;
    this.batch = [];
    this.pending = this.pending.then(async () => {
      if (this.canceled) return;
      try {
        const result = await this.transcribe(encodeSpeech(frames));
        if (this.canceled) return;
        if (!result.ok && result.reason !== "no-speech") {
          this.error ||= result.error || "Transcription failed. Check your draft before sending.";
          return;
        }
        const text = result.ok ? result.text.trim() : "";
        if (!text) {
          this.emptyTranscript = true;
          return;
        }
        this.append(text);
        this.receivedText = true;
      } catch {
        this.error ||= "Transcription failed. Check your draft before sending.";
      }
    });
  }

  cancel() {
    this.canceled = true;
    this.batch = [];
  }

  async finish() {
    if (this.finished || this.canceled) return { status: "canceled" } as const;
    this.finished = true;
    this.add(this.buffer.flush());
    this.submit();
    await this.pending;
    if (this.canceled) return { status: "canceled" } as const;
    // A rejected noise candidate never reaches the service. An empty result
    // for actual captured speech could mean missing words. Keep it for review.
    if (this.receivedText && (this.emptyTranscript || this.error)) {
      return { status: "review", message: "Some words may be missing. Check your draft before sending." } as const;
    }
    if (this.error) return { status: "review", message: this.error } as const;
    if (this.emptyTranscript) {
      return { status: "review", message: "No clear speech was recognized. Try dictating again." } as const;
    }
    return { status: this.receivedText ? "ready" : "silent" } as const;
  }
}
