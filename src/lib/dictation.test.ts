import assert from "node:assert/strict";
import test from "node:test";
import { encodeSpeech, microphonePlan, SpeechBuffer } from "./dictation.ts";
import { DictationSession, type Transcribe } from "./dictation-session.ts";

const quiet = new Int16Array(320);
// Vary the level between frames. A fixed, constant signal is not speech.
const speech = new Int16Array(320).fill(1500);
const soft = new Int16Array(320).fill(960);
const syllableFrame = (i: number) => i % 2 ? speech : soft;

test("Android starts unfiltered and an initial pause cannot re-enable filters", () => {
  const android = "Mozilla/5.0 (Linux; Android 10; K) Chrome/132.0.0.0 Mobile Safari/537.36";
  const first = microphonePlan(android);
  assert.deepEqual(first, { filters: false, retryOnSilence: false });
  const retry = microphonePlan(android, !first.filters);
  assert.deepEqual(retry, { filters: true, retryOnSilence: true });
  assert.deepEqual(microphonePlan(android, !retry.filters), first);
});

test("iPad, iPhone and desktop keep their existing default and accept unfiltered retries", () => {
  for (const agent of [
    "Mozilla/5.0 (iPad; CPU OS 18_0)",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  ]) {
    assert.deepEqual(microphonePlan(agent), { filters: true, retryOnSilence: true });
    assert.deepEqual(microphonePlan(agent, false), { filters: false, retryOnSilence: true });
  }
});

test("a flat microphone prompts one recovery attempt without uploading silence", () => {
  const buffer = new SpeechBuffer();
  for (let i = 1; i <= 750; i++) {
    assert.equal(buffer.push(quiet), undefined);
    assert.equal(buffer.shouldRetryInput, i === 100);
  }
  assert.equal(buffer.hasSignal, false);
  assert.equal(buffer.flush(), undefined);
  for (let i = 0; i < 20; i++) buffer.push(syllableFrame(i));
  assert.equal(buffer.hasSignal, true);
  assert.equal(buffer.flush()?.length, 20);
});

test("a brief startup sound followed by silence allows one same-track retry", () => {
  const buffer = new SpeechBuffer();
  assert.equal(buffer.inputSummary, "No audio frames arrived.");
  for (let i = 1; i <= 250; i++) {
    assert.equal(buffer.push(i === 2 ? syllableFrame(i) : quiet), undefined);
    assert.equal(buffer.shouldRetryInput, i === 100);
  }
  assert.equal(buffer.flush(), undefined);
  assert.match(buffer.inputSummary, /0\.02 of 5\.00 seconds/);
  for (let i = 0; i < 10; i++) buffer.push(syllableFrame(i));
  assert.ok(buffer.flush());
});

test("recovery leaves a word starting at the two-second boundary alone", () => {
  const buffer = new SpeechBuffer();
  for (let i = 1; i <= 200; i++) {
    buffer.push(i >= 99 && i <= 105 ? syllableFrame(i) : quiet);
    assert.equal(buffer.shouldRetryInput, false);
  }
});

test("steady quiet noise alone does not trigger transcription or recovery", () => {
  const buffer = new SpeechBuffer();
  const faint = Int16Array.from(quiet, (_, i) => Math.round(100 * Math.sin(i)));
  for (let i = 0; i < 300; i++) {
    assert.equal(buffer.push(faint), undefined);
    assert.equal(buffer.shouldRetryInput, false);
  }
  assert.equal(buffer.flush(), undefined);
  assert.equal(buffer.hasSignal, true);
});

test("near-zero input gets a single recovery attempt even when a sample is nonzero", () => {
  const buffer = new SpeechBuffer();
  const tiny = new Int16Array(320).fill(1);
  for (let i = 1; i <= 300; i++) {
    assert.equal(buffer.push(tiny), undefined);
    assert.equal(buffer.shouldRetryInput, i === 100);
  }
  assert.equal(buffer.peakDbFS, -90);
  assert.equal(buffer.flush(), undefined);
});

test("quiet speech above the background survives a pause and is boosted for transcription", () => {
  const buffer = new SpeechBuffer();
  const tone = (peak: number) => Int16Array.from(quiet, (_, i) => Math.round(peak * Math.sin(i * Math.PI / 40)));
  const background = tone(8);
  for (let i = 0; i < 60; i++) buffer.push(background);
  const syllable = [12, 32, 64, 128, 96, 48, 16, 8].map(tone);
  for (const frame of syllable) buffer.push(frame);
  const chunks: Int16Array[][] = [];
  for (let i = 0; i < 150; i++) {
    const phrase = buffer.push(background);
    if (phrase) chunks.push(phrase);
    assert.equal(buffer.shouldRetryInput, false);
  }
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].includes(syllable[0]));
  const wav = Buffer.from(encodeSpeech(chunks[0]), "base64");
  const offset = 44 + chunks[0].indexOf(syllable[3]) * 640;
  assert.equal(wav.readInt16LE(offset + 20 * 2), 4096);
  assert.equal(wav.readInt16LE(offset + 60 * 2), -4096);
  assert.equal(syllable[3][20], 128);
  assert.equal(buffer.flush(), undefined);
  for (const frame of syllable) buffer.push(frame);
  assert.ok(buffer.flush()?.includes(syllable.at(-1)!));
});

test("softer words after speech starts keep a sentence in one request", () => {
  const buffer = new SpeechBuffer();
  const background = new Int16Array(320).fill(10);
  const softer = new Int16Array(320).fill(22);
  for (let i = 0; i < 50; i++) buffer.push(background);
  for (let i = 0; i < 5; i++) buffer.push(new Int16Array(320).fill(i % 2 ? 52 : 42));
  for (let i = 0; i < 80; i++) {
    assert.equal(buffer.push(i % 2 ? softer : background), undefined);
  }
  assert.equal(buffer.flush()?.at(-1), softer);
});

test("room noise and isolated clicks do not qualify as quiet speech", () => {
  const buffer = new SpeechBuffer();
  for (let i = 0; i < 500; i++) {
    const rms = i % 100 === 0 ? 125 : 10 + (i % 7);
    assert.equal(buffer.push(new Int16Array(320).fill(rms)), undefined);
  }
  assert.equal(buffer.flush(), undefined);
});

test("pauses finish one phrase without closing capture or uploading silence", () => {
  const buffer = new SpeechBuffer();
  for (const seconds of [2, 5, 15]) {
    for (let i = 0; i < 20; i++) assert.equal(buffer.push(syllableFrame(i)), undefined);
    let chunks = 0;
    for (let i = 0; i < seconds * 50; i++) {
      const phrase = buffer.push(quiet);
      assert.equal(buffer.shouldRetryInput, false);
      if (phrase) {
        chunks++;
        assert.equal(phrase.filter((frame) => frame === speech || frame === soft).length, 20);
      }
    }
    assert.equal(chunks, 1);
  }
  assert.equal(buffer.flush(), undefined);
});

test("a manual stop flushes the final words once, including the quiet lead-in", () => {
  const buffer = new SpeechBuffer();
  for (let i = 0; i < 5000; i++) assert.equal(buffer.push(quiet), undefined);
  for (let i = 0; i < 10; i++) buffer.push(syllableFrame(i));
  const frames = buffer.flush()!;
  assert.equal(frames.length, 25);
  assert.equal(frames.at(-1), speech);
  assert.equal(buffer.flush(), undefined);
  const wav = Buffer.from(encodeSpeech(frames), "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(wav.readInt16LE(wav.length - 2), 1500);
});

test("continuous speech is bounded per request and capture continues", () => {
  const buffer = new SpeechBuffer();
  const batches: Int16Array[][] = [];
  for (let i = 0; i < 4100; i++) {
    const chunk = buffer.push(syllableFrame(i));
    if (chunk) batches.push(chunk);
  }
  batches.push(buffer.flush()!);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [2000, 2000, 100],
  );
  assert.ok(encodeSpeech(batches[0]).length <= 1_710_000);
});

const tone = Int16Array.from(quiet, (_, i) => Math.round(400 * Math.sin(2 * Math.PI * i / 16)));
const sparse = new Set([51, 65, 85, 102]);

test("spaced 20 ms bursts, steady hum and quiet do not qualify as words", async () => {
  for (const frames of [
    Array.from({ length: 750 }, (_, i) => sparse.has(i) ? tone : quiet),
    Array(750).fill(tone),
    Array(750).fill(quiet),
  ]) {
    let uploads = 0;
    const session = new DictationSession(async () => {
      uploads++;
      return { ok: true, text: "unexpected" };
    }, () => {});
    for (const frame of frames) session.push(frame);
    assert.equal((await session.finish()).status, "silent");
    assert.equal(uploads, 0);
  }
});

function talk(session: DictationSession, count = 30) {
  for (let i = 0; i < count; i++) session.push(syllableFrame(i));
}

function pause(session: DictationSession, seconds: number) {
  for (let i = 0; i < seconds * 50; i++) session.push(quiet);
}

test("short prompts separated by pauses form one bounded upload, with the final words once", async () => {
  for (const seconds of [2, 5, 15, 30]) {
    const audio: Buffer[] = [];
    const draft: string[] = [];
    const session = new DictationSession(async wav => {
      audio.push(Buffer.from(wav, "base64"));
      return { ok: true, text: "first date near a botanical garden" };
    }, text => draft.push(text));
    pause(session, seconds);
    talk(session);
    for (let i = 0; i < seconds * 50; i++) session.push(sparse.has(i) ? tone : quiet);
    talk(session, 12);
    await Promise.resolve();
    assert.equal(audio.length, 0);
    assert.equal((await session.finish()).status, "ready");
    assert.equal(audio.length, 1);
    const samples = new Int16Array(audio[0].buffer, audio[0].byteOffset + 44, (audio[0].length - 44) / 2);
    assert.equal(samples.filter(value => value === 1500).length, 21 * 320);
    assert.equal(samples.filter(value => value === 960).length, 21 * 320);
    assert.equal(samples.at(-1), 1500);
    assert.ok(samples.length <= 82 * 320);
    assert.deepEqual(draft, ["first date near a botanical garden"]);
  }
});

function deferredTranscript() {
  type Reply = { ok: true; text: string };
  let resolve!: (value: Reply) => void;
  const promise = new Promise<Reply>(done => { resolve = done; });
  return { promise, resolve };
}

test("finish waits for queued and final transcripts, preserving order and typed edits", async () => {
  let draft = "typed";
  const first = deferredTranscript();
  const final = deferredTranscript();
  let calls = 0;
  const session = new DictationSession(() => ++calls === 1 ? first.promise : final.promise,
    text => { draft += " " + text; });
  talk(session, 650);
  pause(session, 2);
  talk(session);
  let sent = false;
  const finish = session.finish().then(result => { sent = result.status === "ready"; });
  assert.equal((await session.finish()).status, "canceled");
  assert.equal(calls, 1);
  draft += "edit";
  first.resolve({ ok: true, text: "one" });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(calls, 2);
  assert.equal(draft, "typededit one");
  assert.equal(sent, false);
  final.resolve({ ok: true, text: "two" });
  await finish;
  assert.equal(sent, true);
  assert.equal(draft, "typededit one two");
});

test("an interrupted, failed, or empty transcription cannot silently submit a partial draft", async () => {
  for (const failure of [
    async () => ({ ok: false, reason: "no-speech", error: "No speech" } as const),
    async () => ({ ok: true, text: "  " } as const),
    async () => ({ ok: false, error: "Service busy" } as const),
    async () => { throw Error("Connection interrupted"); },
  ] satisfies Transcribe[]) {
    for (const failFirst of [false, true]) {
      let first = true;
      const draft: string[] = [];
      const session = new DictationSession(async () => {
        const fail = first === failFirst;
        first = false;
        return fail ? failure() : { ok: true, text: "valid" };
      }, text => draft.push(text));
      talk(session, 650);
      pause(session, 2);
      talk(session);
      const result = await session.finish();
      assert.equal(result.status, "review");
      assert.match(result.message, /missing/);
      assert.deepEqual(draft, ["valid"]);
    }
  }
});

test("an empty transcript is distinct from a service error and from microphone silence", async () => {
  for (const empty of [false, true]) {
    const session = new DictationSession(async () => empty
      ? { ok: false, reason: "no-speech", error: "No speech" }
      : { ok: false, error: "Service busy" }, () => {});
    talk(session);
    const result = await session.finish();
    assert.equal(result.status, "review");
    assert.match(result.message, empty ? /No clear speech/ : /Service busy/);
  }
});

test("cancel during transcription ignores late results and skips remaining uploads", async () => {
  const deferred = deferredTranscript();
  let calls = 0;
  const draft: string[] = [];
  const session = new DictationSession(() => { calls++; return deferred.promise; }, text => draft.push(text));
  talk(session, 650);
  pause(session, 2);
  talk(session);
  const done = session.finish();
  await Promise.resolve();
  session.cancel();
  deferred.resolve({ ok: true, text: "late" });
  assert.equal((await done).status, "canceled");
  assert.equal(calls, 1);
  assert.deepEqual(draft, []);
});

test("combining adjacent phrases never exceeds the server's 40-second WAV limit", async () => {
  const sizes: number[] = [];
  const session = new DictationSession(async wav => {
    sizes.push(wav.length);
    return { ok: true, text: "okay" };
  }, () => {});
  talk(session, 200);
  pause(session, 3);
  talk(session, 2100);
  assert.equal((await session.finish()).status, "ready");
  assert.equal(sizes.length, 3);
  assert.ok(sizes.every(length => length <= 1710000));
});
