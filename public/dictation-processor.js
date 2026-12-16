// Capture at the device rate. Emit 20 ms frames of 16 kHz mono audio for speech.
class DictationProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(320);
    this.offset = 0;
    this.phase = 0;
    this.total = 0;
    this.count = 0;
    this.done = false;
    this.port.onmessage = () => {
      this.done = true;
      if (this.offset) this.port.postMessage(this.frame);
      this.port.postMessage(null);
    };
  }

  process(inputs) {
    if (this.done) return false;
    const samples = inputs[0]?.[0];
    if (!samples) return true;
    for (let i = 0; i < samples.length; i++) {
      this.total += samples[i];
      this.count++;
      this.phase += 16000;
      if (this.phase < sampleRate) continue;
      this.phase -= sampleRate;
      const value = Math.max(-1, Math.min(1, this.total / this.count));
      this.frame[this.offset++] = Math.round(value * 32767);
      this.total = 0;
      this.count = 0;
      if (this.offset === this.frame.length) {
        this.port.postMessage(this.frame, [this.frame.buffer]);
        this.frame = new Int16Array(320);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("dictation", DictationProcessor);
