// The worklet produces 20 ms frames. Keep a short lead-in so quiet initial
// consonants survive the speech threshold, without accumulating long pauses.
const LEAD_FRAMES = 15;
const PAUSE_FRAMES = 45;
const MAX_FRAMES = 2000;
const STARTUP_FRAMES = 100; // 2 seconds
const LEVEL_WINDOW = 50; // 1 second of nonzero audio
const MIN_RMS = 6; // Ignore near-zero samples even in a very quiet room.
const NORMAL_RMS = 180;
const MIN_VOICED_FRAMES = 4;

export function microphonePlan(userAgent: string, preferredFilters?: boolean) {
  // Android Chrome can open a silent input with voice processing enabled.
  // Keep the unfiltered setting through an initial pause. A manual retry
  // can still try filters if this phone needs them.
  const android = /\bAndroid\b/i.test(userAgent);
  const filters = preferredFilters ?? !android;
  return { filters, retryOnSilence: !android || filters };
}

export class SpeechBuffer {
  private frames: Int16Array[] = [];
  private voiced = 0;
  private quiet = 0;
  private received = 0;
  private highestRms = 0;
  private audibleFrames = 0;
  private lastAudibleFrame = 0;
  private levels: number[] = [];

  get hasSignal() {
    return this.highestRms > 0;
  }

  get peakDbFS() {
    return Math.round(20 * Math.log10(this.highestRms / 32768));
  }

  get shouldRetryInput() {
    // A startup click can set a high peak even if every subsequent frame
    // is silent. Check once and don't switch while someone starts speaking.
    return this.received === STARTUP_FRAMES &&
      this.audibleFrames < MIN_VOICED_FRAMES &&
      this.received - this.lastAudibleFrame >= LEAD_FRAMES;
  }

  get inputSummary() {
    if (this.received === 0) return "No audio frames arrived.";
    if (!this.hasSignal) return "No microphone signal.";
    const seconds = (frames: number) => (frames * 0.02).toFixed(2);
    return `Signal above minimum for ${seconds(this.audibleFrames)} of ${seconds(this.received)} seconds. Peak ${this.peakDbFS} dBFS.`;
  }

  private isVoiced(rms: number) {
    // Digital silence from a phone's noise suppressor doesn't measure room noise.
    if (rms === 0) return false;
    this.levels.push(rms);
    if (this.levels.length > LEVEL_WINDOW) this.levels.shift();
    if (rms > NORMAL_RMS) return true;
    if (rms < MIN_RMS) return false;

    // Use the quieter fifth of recent frames to estimate background level.
    // Require a 3x rise to start. Once speech is established, a smaller rise
    // keeps soft words from being counted as a pause mid-sentence.
    const sorted = [...this.levels].sort((a, b) => a - b);
    const background = sorted[Math.floor(sorted.length / 5)];
    return rms > background * (this.voiced >= MIN_VOICED_FRAMES ? 1.8 : 3);
  }

  push(frame: Int16Array): Int16Array[] | undefined {
    let power = 0;
    for (const value of frame) power += value * value;
    const rms = Math.sqrt(power / frame.length);
    this.received++;
    if (rms >= MIN_RMS) {
      this.audibleFrames++;
      this.lastAudibleFrame = this.received;
    }
    this.highestRms = Math.max(this.highestRms, rms);
    const speech = this.isVoiced(rms);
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
    const speech = this.voiced >= MIN_VOICED_FRAMES ? this.frames : undefined;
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
  // Boost only faint phrases, after detection. A single gain for the entire
  // phrase keeps natural changes in volume and leaves normal audio untouched.
  let peak = 0;
  for (const frame of frames) {
    for (const value of frame) peak = Math.max(peak, Math.abs(value));
    if (peak >= 1024) break;
  }
  const gain = peak > 0 && peak < 1024 ? Math.min(128, 4096 / peak) : 1;
  let offset = 44;
  for (const frame of frames) {
    const pcm = gain === 1 ? frame : frame.map((sample) => Math.round(sample * gain));
    bytes.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), offset);
    offset += frame.byteLength;
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(binary);
}
