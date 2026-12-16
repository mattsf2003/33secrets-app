import assert from "node:assert/strict";
import test from "node:test";
import { encodeSpeech, SpeechBuffer } from "./dictation.ts";

const quiet = new Int16Array(320);
const speech = new Int16Array(320).fill(1500);

test("pauses finish one phrase without closing capture or uploading silence", () => {
  const buffer = new SpeechBuffer();
  for (const seconds of [2, 5, 15]) {
    for (let i = 0; i < 20; i++) assert.equal(buffer.push(speech), undefined);
    let chunks = 0;
    for (let i = 0; i < seconds * 50; i++) {
      const phrase = buffer.push(quiet);
      if (phrase) {
        chunks++;
        assert.equal(phrase.filter((frame) => frame === speech).length, 20);
      }
    }
    assert.equal(chunks, 1);
  }
  assert.equal(buffer.flush(), undefined);
});

test("a manual stop flushes the final words once, including the quiet lead-in", () => {
  const buffer = new SpeechBuffer();
  for (let i = 0; i < 5000; i++) assert.equal(buffer.push(quiet), undefined);
  for (let i = 0; i < 10; i++) buffer.push(speech);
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
    const chunk = buffer.push(speech);
    if (chunk) batches.push(chunk);
  }
  batches.push(buffer.flush()!);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [2000, 2000, 100],
  );
  assert.ok(encodeSpeech(batches[0]).length <= 1_710_000);
});
