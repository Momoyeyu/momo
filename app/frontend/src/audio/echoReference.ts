import {MAX_ECHO_GAIN, OutputClock} from "./outputClock";
import {DigitalLoopback} from "./digitalLoopback";
import {ASR_SAMPLE_RATE, Resampler} from "./pcm";

// Hardware and browser echo cancellation stay enabled. This last check is
// for recognizably delayed copies of the game's own speech, including digital
// loopback. Keep mixed near-end speech even when the player's voice is quieter.
const EXPIRES_MS = 450;
const WINDOW = Math.round(ASR_SAMPLE_RATE * EXPIRES_MS / 1000);
const MIN_ENERGY = .00000008;
const listeners = new Set<EchoReference>();
const outputs = new Set<MessagePort>();

// Closing a mic does not recall sound already travelling to the device.
// Bridge a rapid reopen with output alone. Never retain input or ASR state.
let tail: {
  source: MessagePort;
  samples: Float32Array;
  rate: number;
  last: number;
  nextFrame: number;
  timer: ReturnType<typeof setTimeout>;
} | undefined;

function forgetTail() {
  if (!tail) return;
  clearTimeout(tail.timer);
  tail.samples.fill(0);
  tail = undefined;
}

export function captureRate() {
  return listeners.values().next().value?.captureRate;
}

function request(port: MessagePort, enabled: boolean) {
  port.postMessage({type: "reference", enabled});
}

/** A player can be created before or after the microphone. */
export function observeOutput(port: MessagePort) {
  outputs.add(port);
  if (listeners.size) request(port, true);
  return () => {
    if (tail?.source === port) forgetTail();
    outputs.delete(port);
  };
}

export function playedVoice(port: MessagePort, samples: Float32Array, rate: number, firstFrame?: number) {
  if (!listeners.size || !outputs.has(port)) return;
  for (const listener of listeners) listener.append(samples, rate, port, firstFrame);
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

/** Normalizing by energy prevents a loud, unrelated beat from winning.
 * Search every other candidate across the window and all positions locally. */
function locate(ref: Float32Array, end: number, frame: Float32Array, power: number, near?: number) {
  let best = 0, center = 0;
  const lo = near === undefined ? 0 : Math.max(0, near - frame.length);
  const hi = near === undefined ? end : Math.min(end, near + frame.length);
  const stride = near === undefined ? 2 : 1;
  for (let start = hi; start >= lo; start -= stride) {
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

// A 48 kHz output can arrive one or two hardware samples off the
// microphone clock. A single 16 kHz tap then gets the polarity of a
// fricative wrong. Solve a small regularized least-squares problem around
// the tracked delay. The fit never sees any text or the recognition result.
const TAPS = 7;
const HALF = (TAPS-1) / 2;
class FractionalPath {
  private matrix = new Float64Array(TAPS * (TAPS+1));
  private h = new Float64Array(TAPS);
  private residual = new Float32Array(512);
  private consecutive = 0;
  private stable = false;
  private offset?: number;
  private lastDelay = 0;

  estimate(frame: Float32Array, ref: Float32Array, center: number, path: EchoPath, power: number) {
    const gain = path.gain;
    if (this.offset !== path.delay) {
      if (this.offset === undefined || Math.abs(this.offset-path.delay)>1) this.clear();
      this.offset = path.delay;
    }
    if (frame.length > this.residual.length || center < HALF || center+frame.length+HALF > ref.length) return;
    const a = this.matrix, stride = TAPS + 1;
    a.fill(0);
    const start = center - HALF;
    for (let n=0; n<frame.length; n++) {
      for (let j=0; j<TAPS; j++) {
        const row = j * stride;
        const x = ref[start+n+j];
        for (let k=0; k<=j; k++) a[row+k] += x * ref[start+n+k];
        a[row+TAPS] += x * frame[n];
      }
    }
    const energy = a[HALF * stride + HALF];
    if (energy < power * .05 || energy * gain * gain < power * .18) return;
    const ridge = energy * .001;
    for (let j=0; j<TAPS; j++) {
      for (let k=0; k<j; k++) a[k*stride+j] = a[j*stride+k];
      a[j*stride+j] += ridge;
    }
    a[HALF*stride+TAPS] += ridge * gain;
    // The diagonal makes the Gram matrix positive definite even in silence.
    for (let j=0; j<TAPS; j++) {
      const row = j * stride;
      for (let k=j+1; k<TAPS; k++) {
        const multiplier = a[k*stride+j] / a[row+j];
        for (let m=j+1; m<=TAPS; m++) a[k*stride+m] -= multiplier * a[row+m];
      }
    }
    let sum = 0, norm = 0;
    for (let j=TAPS-1; j>=0; j--) {
      const row = j * stride;
      let value = a[row+TAPS];
      for (let k=j+1; k<TAPS; k++) value -= a[row+k] * this.h[k];
      const h = this.h[j] = value / a[row+j];
      sum += h;
      norm += h*h;
    }
    if (sum/gain < .55 || sum/gain > 1.55 || norm > gain*gain*2.8) return;
    let error = 0;
    for (let n=0; n<frame.length; n++) {
      let y=frame[n];
      for (let k=0; k<TAPS; k++) y-=this.h[k]*ref[start+n+k];
      this.residual[n]=y;
      error += y*y;
    }
    if (!Number.isFinite(error) || error >= .48 * power) return;
    // First establish that a local interpolation explains the signal.
    // Reflected speech needs the longer-path logic below.
    const lag = this.h.reduce((acc,v,i)=>acc + v*(i-HALF), 0) / sum;
    const precise = error < .0004 * power && Math.abs(lag) > .14 && Math.abs(lag) < .72;
    if (precise && Math.abs(sum/gain-1)<.10) {
      this.consecutive = Math.abs(this.lastDelay-lag) < .12 ? this.consecutive + 1 : 1;
      this.lastDelay = lag;
      if (this.consecutive >= 3) this.stable = true;
    } else this.consecutive = 0;
    if (!this.stable) return;
    // The near-end floor is low enough to keep a quiet interjection.
    // A fricative with little low-frequency energy is otherwise easy to
    // mistake for a new speaker even if the voice path is unchanged.
    if (error < power * .003 || error < .000014 * frame.length ||
        (error < power * .075 && error < .00015 * frame.length)) {
      frame.fill(0);
    } else {
      frame.set(this.residual.subarray(0,frame.length));
    }
    return true;
  }

  clear() {
    this.stable = false;
    this.consecutive = 0;
    this.offset = undefined;
    this.h.fill(0);
    this.matrix.fill(0);
    this.residual.fill(0);
  }
}

export class EchoReference {
  private samples = new Float32Array(WINDOW);
  private fractional = new FractionalPath();
  private used = 0;
  private source?: MessagePort;
  private rate = 0;
  private nextFrame?: number;
  private written = 0;
  private captured = 0;
  private inputFrame = 0;
  private aligned?: EchoPath;
  private last = -Infinity;
  private resampler?: Resampler;
  private clock?: OutputClock;
  private direct?: DigitalLoopback;
  private reacquiring = false;

  captureRate?: number;

  start(rate?: number) {
    this.captureRate = rate;
    this.inputFrame = 0;
    if (tail) {
      const {samples, source, nextFrame, last} = tail;
      const remaining = last + EXPIRES_MS - performance.now();
      if (rate === tail.rate && remaining > 0) {
        const recent = samples.subarray(-Math.ceil(remaining * rate / 1000));
        this.append(recent, rate, source, nextFrame - recent.length);
        this.last = last; // Reopening must not renew the original timestamp.
        this.reacquiring = true;
      }
      forgetTail();
    }
    if (!listeners.size) for (const port of outputs) request(port, true);
    listeners.add(this);
  }

  stop() {
    if (listeners.delete(this) && !listeners.size) {
      for (const port of outputs) request(port, false);
      const remaining = this.last + EXPIRES_MS - performance.now();
      if (remaining > 0 && this.direct && this.source && outputs.has(this.source) && this.nextFrame !== undefined) {
        tail = {
          samples: this.direct.recent(Math.ceil(remaining * this.rate / 1000)),
          source: this.source, rate: this.rate, nextFrame: this.nextFrame, last: this.last,
          timer: setTimeout(forgetTail, remaining),
        };
      }
    }
    this.reset();
  }

  private reset() {
    this.samples.fill(0);
    this.fractional.clear();
    this.used = 0;
    this.nextFrame = undefined;
    this.written = this.captured = 0;
    this.aligned = undefined;
    this.last = -Infinity;
    this.source = undefined;
    this.resampler = undefined;
    this.clock?.clear();
    this.clock = undefined;
    this.direct?.clear();
    this.direct = undefined;
  }

  append(input: Float32Array, rate: number, source?: MessagePort, firstFrame?: number) {
    this.reacquiring = false;
    const now = performance.now();
    // A main-thread stall delays both ports. Only the render clock can
    // distinguish a real pause in the waveform from delayed callbacks.
    const gap = firstFrame == null || this.nextFrame == null ? 0 : firstFrame - this.nextFrame;
    if (!this.resampler || source !== this.source || this.rate !== rate || now - this.last > EXPIRES_MS
        || gap < 0 || gap >= rate * EXPIRES_MS / 1000) {
      this.reset();
      this.source = source;
      this.rate = rate;
      // Capture may already be in the middle of a VAD packet when a
      // speaker starts. Locate the leading edge, not a later similar vowel.
      this.used = 512;
      this.resampler = new Resampler(rate);
      if (rate > ASR_SAMPLE_RATE && rate <= 96000) {
        this.clock = new OutputClock(rate, WINDOW);
        if (rate === this.captureRate)
          this.direct = new DigitalLoopback(Math.ceil(rate * EXPIRES_MS / 1000));
      }
    } else if (gap) {
      const silence = new Float32Array(gap);
      this.direct?.append(silence);
      this.store(this.clock?.append(silence, this.resampler) ?? this.resampler.push(silence));
    }
    this.last = now;
    this.nextFrame = firstFrame == null ? undefined : firstFrame + input.length;
    this.direct?.append(input);
    this.store(this.clock?.append(input, this.resampler) ?? this.resampler.push(input));
  }

  isLoopback(input: Float32Array) {
    return !!this.direct && performance.now() - this.last <= EXPIRES_MS && this.direct.matches(input);
  }

  private store(block: Float32Array) {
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
    let inputFrame = this.inputFrame;
    this.inputFrame += frame.length;
    let base = this.captured - this.written + this.used;
    this.captured += frame.length;
    if (!this.used || frame.length < 160) return;
    if (performance.now() - this.last > EXPIRES_MS) {
      this.reset();
      return;
    }
    if (this.reacquiring) {
      // The device may start halfway through a syllable. Skip only the
      // leading zeros and filter transient when fitting the new clock.
      // Keep those samples in the result, including any quiet player onset.
      const start = frame.findIndex(x => x !== 0);
      if (start < 0) return;
      if (start > 0 && start + 8 + 160 <= frame.length) {
        frame = frame.subarray(start + 8);
        base += start + 8;
        inputFrame += start + 8;
      }
    }
    // A single approximate match at mic startup can be a quiet filter
    // transient. Give it one frame to repeat before searching the full
    // playback history again. Confirmed paths can bridge a longer pause.
    const pathAgeLimit = this.aligned?.count === 1 && !this.aligned.coherent ? 1 : 20;
    if (this.reacquiring || (this.aligned && ++this.aligned.age > pathAgeLimit)) {
      this.aligned = undefined;
      this.fractional.clear();
    }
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

    let locked = predicted !== undefined && predicted >= 0 && predicted <= end;
    const coarse = locked ? predicted : locate(this.samples, end, frame, power);
    // High frequencies and partial frames may have no coarse match after
    // decimation. Only a full-rate waveform match can suppress them.
    let center = coarse ?? end;
    // An initial vowel may match a different period. Check the next packet
    // and the first voiced frame after a gap against the full playback clock.
    const verify = this.aligned && (this.aligned.count === 1 || this.aligned.age >= 4);
    const exact = this.clock?.match(frame, power, center + this.written - this.used, inputFrame,
      !locked ? "acquire" : verify ? "verify" : "track");
    if (exact) {
      this.reacquiring = false;
      this.aligned = {
        delay: base - center - exact.shift, gain: exact.gain, age: 0, error: 0,
        count: (this.aligned?.count ?? 0) + 1, coherent: (this.aligned?.coherent ?? 0) + 1,
      };
      return;
    }
    if (coarse === undefined) return;
    const radius = locked ? 4 : 2;
    let match = correlate(this.samples, frame, power, Math.max(0, center - radius), Math.min(end, center + radius));
    // A browser resampling a media stream may add or remove a whole render
    // packet. The old delay then predicts a different syllable. Reacquire
    // only if both the waveform and its transient match much more closely.
    if (locked && this.aligned && (match.explained < .8 || match.detail < .5)) {
      const candidate = locate(this.samples, end, frame, power, center);
      if (candidate !== undefined && Math.abs(candidate - center) > radius) {
        const next = correlate(this.samples, frame, power, Math.max(0, candidate - 2), Math.min(end, candidate + 2));
        const ratio = next.gain / this.aligned.gain;
        if (next.explained > .84 && next.explained > match.explained + .13 &&
            next.detail > .6 && ratio > .6 && ratio < 1.45) {
          match = next;
          center = next.at;
          locked = false;
          this.fractional.clear();
        }
      }
    }
    const {at, gain, explained, detail} = match;
    if (!Number.isFinite(gain) || Math.abs(gain) > MAX_ECHO_GAIN) return;

    if (locked && this.aligned && this.aligned.count >= 3 && center+frame.length+HALF <= this.used &&
        this.fractional.estimate(frame,this.samples,center,this.aligned,power)) {
      this.aligned.age=0;
      return;
    }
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
