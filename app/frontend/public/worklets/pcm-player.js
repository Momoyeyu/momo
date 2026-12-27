// One mono voice for live speech, history replay and settings audition.
// All timing uses the output clock, never the transport packet boundaries.

// Transposed direct form II. Coefficients are fixed for the life of the device.
class Biquad {
  constructor(b0, b1, b2, a0, a1, a2) {
    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
    this.reset();
  }

  reset() {
    this.s1 = this.s2 = 0;
  }

  tick(input) {
    const out = this.b0 * input + this.s1;
    this.s1 = this.b1 * input - this.a1 * out + this.s2;
    this.s2 = this.b2 * input - this.a2 * out;
    return out;
  }

  static highPass(hz) {
    const w = 2 * Math.PI * hz / sampleRate;
    const c = Math.cos(w), alpha = Math.sin(w) / Math.SQRT2;
    return new Biquad((1 + c) / 2, -1 - c, (1 + c) / 2, 1 + alpha, -2 * c, 1 - alpha);
  }

  static presence(hz, q, db) {
    const w = 2 * Math.PI * hz / sampleRate;
    const c = Math.cos(w), alpha = Math.sin(w) / (2 * q), a = 10 ** (db / 40);
    return new Biquad(1 + alpha * a, -2 * c, 1 - alpha * a, 1 + alpha / a, -2 * c, 1 - alpha / a);
  }
}

// Use queued PCM as a short look-ahead. The mean gain over the next 3 ms
// anticipates peaks without a delay line at the output or per-sample clipping.
class PeakGuard {
  constructor(frames) {
    this.samples = new Float32Array(frames);
    this.gains = new Float64Array(frames);
    this.release = 1 - Math.exp(-1 / (.115 * sampleRate));
    this.reset();
  }

  reset() {
    this.read = this.count = this.total = 0;
    this.gain = 1;
  }

  push(x) {
    const peak = Math.abs(x);
    this.gain += (1 - this.gain) * this.release;
    if (peak * this.gain > .77) this.gain = .77 / peak;
    const index = (this.read + this.count) % this.samples.length;
    this.samples[index] = x;
    this.gains[index] = this.gain;
    this.total += this.gain;
    this.count++;
  }

  shift() {
    const x = this.samples[this.read] * (this.total / this.count);
    this.total -= this.gains[this.read];
    this.read = (this.read + 1) % this.samples.length;
    this.count--;
    return x;
  }
}

function smooth(x) {
  return x * x * (3 - 2 * x);
}

// Follow speech level across the utterance. Silence, room tone and isolated
// peaks must not set the gain. Work only on audio already being rendered.
class SpeechLevel {
  constructor() {
    this.length = Math.round(.025 * sampleRate);
    this.rise = 1 - Math.exp(-1 / (.15 * sampleRate));
    this.fall = 1 - Math.exp(-1 / (.06 * sampleRate));
    this.levels = new Uint32Array(40);
    this.reset();
  }

  reset() {
    this.levels.fill(0);
    this.count = this.frames = this.sum = 0;
    this.gain = this.target = 1;
  }

  percentile(p) {
    let index = Math.ceil(this.frames * p);
    for (let i = 0; i < this.levels.length; i++) {
      if ((index -= this.levels[i]) <= 0) return i - 40;
    }
    return 0;
  }

  updateTarget() {
    // Blend the upper syllables with the body of the voice so one emphatic
    // vowel cannot turn down the whole line. Keep steady tones at unity.
    const upper = this.percentile(.9);
    const spread = upper - this.percentile(.25);
    const speechDb = (2 * upper + this.percentile(.65)) / 3;
    // Start reducing loud speech after 100 ms. Lifting soft speech requires
    // 425 ms of active input and a range of at least 5 dB.
    const boost = this.frames >= 17 && spread >= 5 ? 4.5 : 0;
    const db = Math.max(-6, Math.min(boost, -15.5 - speechDb));
    const weight = Math.min(1, Math.max(0, (spread - 3) / 2));
    this.target = 10 ** (db * weight / 20);
  }

  tick(sample) {
    this.sum += sample * sample;
    if (++this.count === this.length) {
      const level = Math.round(10 * Math.log10(this.sum / this.count));
      this.count = this.sum = 0;
      if (level >= -38) {
        this.levels[Math.min(39, level + 40)]++;
        this.frames++;
        if (this.frames >= 4) this.updateTarget();
      }
    }
    this.gain += (this.target - this.gain) * (this.target > this.gain ? this.rise : this.fall);
    return sample * this.gain;
  }
}

// Convert only when the open microphone uses a faster clock. Read ahead
// from already queued PCM, including across packet boundaries. A mirrored
// window makes each convolution contiguous, with no allocation in process().
class VoiceInterpolator {
  constructor({source, phases, taps, kernel}) {
    this.source = source;
    this.phases = phases;
    this.taps = taps;
    this.kernel = kernel;
    this.history = new Float32Array(2 * taps);
    this.reset();
  }

  reset() {
    this.history.fill(0);
    this.offset = 0;
    this.pending = this.taps / 2 + 1;
    this.position = 0;
    this.remainder = 0;
  }

  add(length) {
    const numerator = length * sampleRate + this.remainder;
    const frames = Math.ceil(numerator / this.source);
    this.remainder = numerator - frames * this.source;
    return frames;
  }

  next(player) {
    const {history, kernel, taps} = this;
    while (this.pending > 0) {
      const sample = player.head < player.queue.length ? player.readSample() : 0;
      history[this.offset] = history[this.offset + taps] = sample;
      if (++this.offset === taps) this.offset = 0;
      this.pending--;
    }
    const row = Math.round(this.position * this.phases / sampleRate) * taps;
    let value = 0;
    for (let i = 0; i < taps; i++) value += history[this.offset + i] * kernel[row + i];
    this.position += this.source;
    if (this.position >= sampleRate) {
      this.position -= sampleRate;
      this.pending++;
    }
    return value;
  }
}

class PcmPlayerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const config = options?.processorOptions;
    this.interpolator = config?.kernel ? new VoiceInterpolator(config) : null;
    this.rumble = Biquad.highPass(48);
    this.clarity = Biquad.presence(2400, .85, 1.15);
    this.edge = Math.round(.003 * sampleRate);
    this.peaks = new PeakGuard(this.edge);
    this.level = new SpeechLevel();
    this.startup = Math.round(.032 * sampleRate);
    this.maxWait = Math.round(.022 * sampleRate);
    this.rendered = 0;
    this.reference = null;
    // At mic activation the room may still be echoing an earlier word.
    // Keep only the most recent output of the current, audible utterance.
    this.history = config?.duplex ? new Float32Array(Math.ceil(sampleRate * .45)) : null;
    this.audible = true;
    this.historyCount = 0;
    this.referenceSize = Math.round(.012 * sampleRate);
    this.referenceUsed = 0;
    this.sequence = 0;
    this.paused = false;
    this.last = 0;
    this.reset();
    this.port.onmessage = ({data}) => {
      if (data.type === "push" && data.samples?.length) {
        this.sequence = data.sequence;
        this.queue.push(data.samples);
        this.buffered += this.interpolator?.add(data.samples.length) ?? data.samples.length;
      } else if (data.type === "sync") {
        // The offline renderer has no wall clock to wait for port delivery.
        this.port.postMessage({type: "queued", sequence: this.sequence, frames: this.buffered});
      } else if (data.type === "pause" && this.paused !== data.paused) {
        this.paused = data.paused;
        if (this.paused) {
          this.referenceUsed = 0;
          this.forgetOutput();
          this.release();
        }
      } else if (data.type === "audible") {
        this.audible = data.enabled;
        this.referenceUsed = 0;
        this.forgetOutput();
      } else if (data.type === "reference") {
        this.reference = data.enabled ? new Float32Array(this.referenceSize) : null;
        this.referenceUsed = 0;
        if (data.enabled && this.historyCount) this.primeReference();
      } else if (data.type === "clear") {
        this.reset();
      }
    };
  }

  forgetOutput() {
    if (this.historyCount) this.history.fill(0);
    this.historyCount = 0;
  }

  rememberOutput(out) {
    const n = this.history.length;
    const at = this.historyCount % n;
    for (let i = 0; i < out.length; i++) this.history[(at + i) % n] = out[i];
    this.historyCount += out.length;
  }

  primeReference() {
    const count = Math.min(this.historyCount, this.history.length);
    const samples = new Float32Array(count);
    const start = this.historyCount - count;
    for (let i = 0; i < count; i++) samples[i] = this.history[(start + i) % this.history.length];
    const firstFrame = this.rendered - count;
    this.port.postMessage({ type: "reference", samples, firstFrame }, [samples.buffer]);
    this.forgetOutput();
  }

  reset() {
    this.forgetOutput();
    this.referenceUsed = 0;
    this.queue = [];
    this.head = this.offset = this.buffered = 0;
    this.waited = 0;
    this.started = false;
    this.interpolator?.reset();
    this.rumble.reset();
    this.clarity.reset();
    this.peaks.reset();
    this.level.reset();
    this.release();
  }

  // Ramp the last output to zero on interruption, without consuming more PCM.
  release() {
    this.tail = this.last;
    this.remaining = this.tail ? this.edge : 0;
    this.attack = this.sum = this.count = 0;
    this.meter = Math.round(.012 * sampleRate);
  }

  // Forward only rendered speech, after EQ and limiting. Never report
  // look-ahead samples, paused queues or packets that were later cancelled.
  sendReference(out, draining) {
    let offset = 0;
    while (offset < out.length) {
      const take = Math.min(out.length - offset, this.referenceSize - this.referenceUsed);
      this.reference.set(out.subarray(offset, offset + take), this.referenceUsed);
      this.referenceUsed += take;
      offset += take;
      if (this.referenceUsed === this.referenceSize || (draining && offset === out.length)) {
        const samples = this.reference.subarray(0, this.referenceUsed);
        // The UI may be busy for several render quanta. Send the actual
        // position in the output, including silence between utterances.
        const firstFrame = this.rendered + offset - samples.length;
        this.port.postMessage({type: "reference", samples, firstFrame}, [samples.buffer]);
        this.reference = new Float32Array(this.referenceSize);
        this.referenceUsed = 0;
      }
    }
  }

  readSample() {
    const chunk = this.queue[this.head];
    const value = chunk[this.offset++];
    if (this.offset === chunk.length) {
      this.queue[this.head++] = null;
      this.offset = 0;
    }
    return value;
  }

  process(_inputs, outputs) {
    const out = outputs[0][0];
    out.fill(0);
    // A normal TTS packet starts immediately. For tiny fragments allow at most
    // one short lead-in so network jitter doesn't chop individual phonemes.
    if (!this.started && this.buffered > 0 && !this.paused) {
      this.started = this.buffered >= this.startup || this.waited >= this.maxWait;
      this.waited += out.length;
    }
    const frames = this.paused || !this.started ? 0 : Math.min(this.buffered, out.length);
    for (let i = 0; i < frames; i++) {
      const ahead = Math.min(this.edge, this.buffered);
      while (this.peaks.count < ahead) {
        const sample = this.interpolator ? this.interpolator.next(this) : this.readSample();
        const equalized = this.clarity.tick(this.rumble.tick(sample));
        this.peaks.push(this.level.tick(equalized));
      }
      this.buffered--;
      // Only taper the outer edges. Crossing a packet must not reset a filter
      // or apply an envelope to another syllable in the same utterance.
      this.attack = Math.min(this.edge, this.attack + 1, this.buffered);
      const level = this.attack === this.edge ? 1 : smooth(this.attack / this.edge);
      const value = this.peaks.shift() * level;
      out[i] = value;
      this.sum += value * value;
      if (++this.count === this.meter) {
        const rms = Math.sqrt(this.sum / this.count);
        this.port.postMessage({type: "rms", sequence: this.sequence, rms});
        this.count = this.sum = 0;
        this.meter = Math.round((rms > .001 ? .025 : .012) * sampleRate);
      }
    }
    for (let i = 0; i < out.length && this.remaining > 0; i++) {
      out[i] += this.tail * smooth(--this.remaining / this.edge);
    }
    if (this.audible && frames) {
      if (this.reference) this.sendReference(out, !this.buffered);
      else if (this.history) this.rememberOutput(out);
    }
    this.rendered += out.length;
    this.last = out[out.length - 1];
    if (frames && !this.buffered) {
      this.port.postMessage({type: "drain", sequence: this.sequence});
      this.reset();
    } else if (this.head >= 128 && this.head >= this.queue.length / 2) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
    return true;
  }
}

registerProcessor("pcm-player", PcmPlayerProcessor);
