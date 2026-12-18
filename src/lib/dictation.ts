// The worklet produces 20 ms frames. Keep a short lead-in so quiet initial
// consonants survive the speech threshold, without accumulating long pauses.
const LEAD_FRAMES = 15;
const PAUSE_FRAMES = 45;
const MAX_FRAMES = 2000;
const SILENT_START_FRAMES = 100; // 2 seconds of digital silence

export class SpeechBuffer {
  private frames: Int16Array[] = [];
  private voiced = 0;
  private quiet = 0;
  private silentStart = 0;
  private signal = false;

  get hasSignal() {
    return this.signal;
  }

  get shouldRetryInput() {
    return !this.signal && this.silentStart === SILENT_START_FRAMES;
  }

  push(frame: Int16Array): Int16Array[] | undefined {
    let power = 0;
    for (const value of frame) power += value * value;
    // Track input for the entire mic session, across phrase flushes. Quiet
    // samples still mean the microphone is delivering a signal.
    if (power > 0) this.signal = true;
    else if (!this.signal) this.silentStart++;
    const speech = power / frame.length > 180 ** 2;
    this.frames.push(frame);
    if (speech) {
      this.voiced++;
      this.quiet = 0;
    } else if (!this.voiced) {
      if (this.frames.length > LEAD_FRAMES) this.frames.shift();
      return;
    } else {
      this.quiet++;
    }

    // Split audio for transcription only. The microphone stays open.
    // Prefer a brief word boundary to splitting a long monologue mid-word.
    const longPhraseBreak = this.frames.length >= 500 && this.quiet >= 12;
    if (this.quiet >= PAUSE_FRAMES || longPhraseBreak || this.frames.length >= MAX_FRAMES) {
      return this.flush();
    }
  }

  flush(): Int16Array[] | undefined {
    const speech = this.voiced >= 4 ? this.frames : undefined;
    this.frames = [];
    this.quiet = 0;
    this.voiced = 0;
    return speech;
  }
}

export function encodeSpeech(frames: Int16Array[]): string {
  const size = frames.reduce((sum, frame) => sum + frame.byteLength, 0);
  const bytes = new Uint8Array(44 + size);
  const header = new DataView(bytes.buffer);
  const ascii = new TextEncoder();
  bytes.set(ascii.encode("RIFF"), 0);
  header.setUint32(4, 36 + size, true);
  bytes.set(ascii.encode("WAVEfmt "), 8);
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // PCM
  header.setUint16(22, 1, true); // mono
  header.setUint32(24, 16000, true);
  header.setUint32(28, 32000, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  bytes.set(ascii.encode("data"), 36);
  header.setUint32(40, size, true);
  let offset = 44;
  for (const frame of frames) {
    bytes.set(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength), offset);
    offset += frame.byteLength;
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(binary);
}
