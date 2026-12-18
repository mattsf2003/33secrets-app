import assert from "node:assert/strict";
import test from "node:test";
import { holdSpeech, speakText, speechIsHeld, stopSpeaking } from "../src/lib/ttsService.ts";

test("dictation does not start a browser speech service just to stop idle playback", (t) => {
  let accesses = 0;
  globalThis.window = {
    clearInterval,
    get speechSynthesis() {
      accesses++;
      throw new Error("Speech service unavailable");
    },
  };
  t.after(() => {
    holdSpeech(false);
    delete globalThis.window;
  });
  stopSpeaking();
  holdSpeech(true);
  assert.equal(speechIsHeld(), true);
  assert.equal(accesses, 0);
});

test("a failed browser read-aloud cancellation cannot prevent the next dictation", (t) => {
  let cancellations = 0;
  globalThis.window = {
    clearInterval, setInterval,
    speechSynthesis: {
      getVoices: () => [{}],
      cancel() {
        cancellations++;
        throw new Error("Speech service unavailable");
      },
    },
  };
  t.after(() => {
    holdSpeech(false);
    stopSpeaking();
    delete globalThis.window;
  });
  assert.equal(speakText("Read this sentence."), true);
  stopSpeaking();
  holdSpeech(true);
  assert.equal(cancellations, 1);
  assert.equal(speechIsHeld(), true);
});
