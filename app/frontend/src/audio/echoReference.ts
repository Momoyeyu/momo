import {ASR_SAMPLE_RATE, Resampler} from "./pcm";

// Hardware and browser echo cancellation stay enabled. This last check is
// for recognizably delayed copies of the game's own speech, including digital
// loopback. Keep mixed near-end speech even when the player's voice is quieter.
const WINDOW = Math.round(ASR_SAMPLE_RATE * .45);
const EXPIRES_MS = 450;
const MIN_ENERGY = .00000008;
const listeners = new Set<EchoReference>();
const outputs = new Set<MessagePort>();

function request(port: MessagePort, enabled: boolean) {
  port.postMessage({type: "reference", enabled});
}

/** A player can be created before or after the microphone. */
export function observeOutput(port: MessagePort) {
  outputs.add(port);
  if (listeners.size) request(port, true);
  return () => outputs.delete(port);
}

export function playedVoice(port: MessagePort, samples: Float32Array, rate: number) {
  if (!listeners.size || !outputs.has(port)) return;
  for (const listener of listeners) listener.append(samples, rate, port);
}

interface EchoPath {
  delay: number;
  gain: number;
  age: number;
  count: number;
  error: number;
  coherent: number;
}

interface Match {
  at: number;
  gain: number;
  explained: number;
  detail: number;
}

/** Coarse search every other reference sample, checking a quarter of the input.
 * Normalizing by energy prevents a loud, unrelated beat from winning. */
function locate(ref: Float32Array, end: number, frame: Float32Array, power: number) {
  let best = 0, center = 0;
  for (let start = end; start >= 0; start -= 2) {
    let cross = 0, energy = 0;
    for (let i = 0; i < frame.length; i += 4) {
      const x = ref[start + i];
      cross += frame[i] * x;
      energy += x * x;
    }
    if (energy < MIN_ENERGY * frame.length / 4) continue;
    const score = cross * cross / energy;
    if (score > best) {
      center = start;
      best = score;
    }
  }
  return best < .05 * power ? undefined : center;
}

/** R² of the waveform and its two-sample difference. Tracking both helps
 * distinguish a real echo from a coincidentally similar vowel. */
function correlate(ref: Float32Array, frame: Float32Array, power: number, lo: number, hi: number): Match {
  let merit = 0, at = lo, gain = 0, explained = 0, detail = 0;
  for (let start = lo; start <= hi; start++) {
    let cross = 0, energy = 0, micDiff = 0, refDiff = 0, crossDiff = 0;
    for (let i = 0; i < frame.length; i++) {
      const x = ref[start + i];
      cross += frame[i] * x;
      energy += x * x;
      if (i >= 2) {
        const dx = x - ref[start + i - 2], dy = frame[i] - frame[i - 2];
        micDiff += dy * dy;
        refDiff += dx * dx;
        crossDiff += dx * dy;
      }
    }
    if (energy < 1e-9 * frame.length) continue;
    const ratio = cross * cross / (energy * power);
    const edge = crossDiff * crossDiff / Math.max(1e-28, micDiff * refDiff);
    const match = ratio + .35 * edge;
    if (match > merit) {
      merit = match;
      explained = ratio;
      gain = cross / energy;
      at = start;
      detail = edge;
    }
  }
  return {at, gain, explained, detail};
}

function track(previous: EchoPath | undefined, current: Match, center: number,
  base: number, power: number, length: number, direct: boolean): EchoPath {
  const {at, gain, explained, detail} = current;
  const error = 1 - explained;
  // Direct digital copies have a stable delay and gain across many frames.
  // A different voice must not change that estimate in the middle of a word.
  const coherent = explained > .993 && detail > .94 && power > length * .0001
    && (!previous || Math.abs(gain / previous.gain - 1) < .05);
  const keepDelay = previous && (Math.abs(at-center)>1 || direct && error>.015);
  return {
    delay: base - (keepDelay ? center : at),
    gain: previous && direct && error > .01 ? previous.gain : previous ? previous.gain * .88 + gain * .12 : gain,
    coherent: Number(coherent) + (previous?.coherent ?? 0),
    count: 1 + (previous?.count ?? 0),
    age: 0,
    error: previous ? Math.min(.15, previous.error * .91 + error * .09) : error,
  };
}

function subtract(frame: Float32Array, ref: Float32Array, offset: number, gain: number) {
  for (let i = 0; i < frame.length; i++) frame[i] -= gain * ref[offset + i];
}

export class EchoReference {
  private samples = new Float32Array(WINDOW);
  private used = 0;
  private source?: MessagePort;
  private rate = 0;
  private written = 0;
  private captured = 0;
  private aligned?: EchoPath;
  private last = -Infinity;
  private resampler?: Resampler;

  start() {
    if (!listeners.size) for (const port of outputs) request(port, true);
    listeners.add(this);
  }

  stop() {
    if (listeners.delete(this) && !listeners.size) {
      for (const port of outputs) request(port, false);
    }
    this.reset();
  }

  private reset() {
    this.samples.fill(0);
    this.used = 0;
    this.written = this.captured = 0;
    this.aligned = undefined;
    this.last = -Infinity;
    this.source = undefined;
    this.resampler = undefined;
  }

  append(input: Float32Array, rate: number, source?: MessagePort) {
    const now = performance.now();
    if (source !== this.source || this.rate !== rate || now - this.last > 80) {
      this.reset();
      this.source = source;
      this.rate = rate;
    }
    this.last = now;
    this.resampler ??= new Resampler(rate);
    const block = this.resampler.push(input);
    const data = block.length > WINDOW ? block.subarray(block.length - WINDOW) : block;
    const overflow = this.used + data.length - WINDOW;
    if (overflow > 0) {
      this.samples.copyWithin(0, overflow, this.used);
      this.used -= overflow;
    }
    this.samples.set(data, this.used);
    this.used += data.length;
    this.written += block.length;
  }

  reduce(frame: Float32Array) {
    const base = this.captured - this.written + this.used;
    this.captured += frame.length;
    if (!this.used || frame.length < 160) return;
    if (performance.now() - this.last > EXPIRES_MS) {
      this.reset();
      return;
    }
    if (this.aligned && ++this.aligned.age > 20) this.aligned = undefined;
    const predicted = this.aligned && base - this.aligned.delay;
    const sourceFrame = frame;
    // Reference and capture use different render quanta. At a packet edge
    // fit only the played part. Do not extend or wrap a partial reference.
    if (predicted !== undefined && predicted >= 0 && predicted + frame.length > this.used) {
      const available = this.used - predicted;
      if (available < 96) return;
      frame = frame.subarray(0, available);
    }
    const end = this.used - frame.length;
    if (end < 0) return;
    let power = 0;
    for (let i = 0; i < frame.length; i++) power += frame[i] * frame[i];
    if (power < frame.length * 1e-9) return;

    const locked = predicted !== undefined && predicted >= 0 && predicted <= end;
    const center = locked ? predicted : locate(this.samples, end, frame, power);
    if (center === undefined) return;
    const radius = locked ? 4 : 2;
    const match = correlate(this.samples, frame, power, Math.max(0, center - radius), Math.min(end, center + radius));
    const {at, gain, explained, detail} = match;
    if (!Number.isFinite(gain) || Math.abs(gain) > 2.5) return;

    // Never smooth across a polarity change. The resulting gain could
    // cross zero and turn a reflected syllable into a false interruption.
    const prev = locked && this.aligned && gain * this.aligned.gain > 0 ? this.aligned : undefined;
    const stable = prev && prev.count >= 2;
    const direct = !!prev && prev.coherent >= 4 && prev.coherent * 3 >= prev.count;
    const confidence = (explained > .90 && detail > .61) || (explained > .63 && detail > .66)
      || (explained > .4 && detail > .45 && power < .00024 * frame.length);
    if (confidence) this.aligned = track(prev, match, center, base, power, frame.length, direct);
    const path = this.aligned;
    if (!path || (!confidence && !prev)) return;

    const relative = gain / path.gain;
    const residual = power * (1 - explained) / frame.length;
    const nearUnity = relative > .85 && relative < 1.12;
    // Preserve a quiet second voice on a direct path, even if most of
    // the frame energy still comes from the speaker.
    if (direct && nearUnity && residual > .00012 && explained > .4 && explained < .986 && detail > .21) {
      subtract(frame, this.samples, center, path.gain);
      return;
    }
    const correlated = relative > .32 && relative < 1.49 && explained > .34 && detail > .32;
    const echoOnly =
      (explained > .992 && detail > .86) ||
      (confidence && (residual < .000065 || (explained > .93 && detail > .75 && !direct))) ||
      (stable && correlated && residual < .00015) ||
      (prev && explained > .86 && detail > .55 && relative > .45 && relative < 1.9) ||
      (stable && correlated && path.error > .023 && relative < .91 && explained > .45 && detail > .43);
    if (echoOnly) {
      // A late reference packet can leave a sliver of the same vowel
      // behind. Suppress at most 2 ms while the level stays within 3 dB.
      const missing = sourceFrame.length - frame.length;
      if (stable && missing > 0 && missing <= ASR_SAMPLE_RATE * .002) {
        let tail = 0;
        for (let i = frame.length; i < sourceFrame.length; i++) tail += sourceFrame[i] ** 2;
        if (tail / missing < 2 * power / frame.length) sourceFrame.fill(0, frame.length);
      }
      frame.fill(0);
    } else if (stable && (direct || path.error < .045) && explained > .025) {
      subtract(frame, this.samples, center, path.gain);
    } else if (explained > .12 && relative > 0) {
      const transfer = stable && (relative > 1.2 || relative < .75) ? path.gain : gain;
      subtract(frame, this.samples, at, transfer);
    }
  }
}
