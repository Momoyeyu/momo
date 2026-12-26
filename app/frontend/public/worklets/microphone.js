// Keep the render quantum private to Web Audio. One transferable batch every
// 16 ms feeds the 32 ms detector, including native 44.1 kHz devices.
class MicrophoneProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = Math.round(sampleRate * .016);
    this.samples = new Float32Array(this.size);
    this.used = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input?.length) return true;
    let offset = 0;
    while (offset < input.length) {
      const length = Math.min(this.size - this.used, input.length - offset);
      this.samples.set(input.subarray(offset, offset + length), this.used);
      this.used += length;
      offset += length;
      if (this.used === this.size) {
        this.port.postMessage(this.samples, [this.samples.buffer]);
        this.samples = new Float32Array(this.size);
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor("momo-pcm-capture", MicrophoneProcessor);
