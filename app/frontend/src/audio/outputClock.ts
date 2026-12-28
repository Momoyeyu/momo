import {ASR_SAMPLE_RATE, type Resampler} from "./pcm";

export const MAX_ECHO_GAIN = 2.5;
const SEARCH_POINTS = 13;

// A digital loopback may arrive at any phase of the output clock
// (e.g. 48 kHz -> 16 kHz). Fitting already-decimated audio cannot recover
// lost high-frequency phase. Keep the anti-aliased source for 450 ms and
// align the signal before discarding samples.
export class OutputClock {
  private readonly history: Float32Array;
  private readonly rate: number;
  private offsets = new Uint32Array(512);
  private blends = new Float64Array(512);
  private lastPhase = -1;
  private filtered = new Float32Array(0);
  private written = 0;
  private phase?: number;
  private gain = 0;
  private confidence = 0;

  constructor(rate: number, capacity: number) {
    this.rate = rate;
    this.history = new Float32Array(Math.ceil((capacity + 2) * rate / ASR_SAMPLE_RATE));
  }

  // The microphone resampler takes 512 readings at a time, but at 44.1 kHz
  // successive batches start at different fractional hardware positions.
  private grid(phase: number) {
    if (phase === this.lastPhase) return;
    this.lastPhase = phase;
    for (let i = 0; i < this.offsets.length; i++) {
      const numerator = phase + i * this.rate;
      this.offsets[i] = Math.floor(numerator / ASR_SAMPLE_RATE);
      this.blends[i] = (numerator % ASR_SAMPLE_RATE) / ASR_SAMPLE_RATE;
    }
  }

  private sample(start: number, i: number) {
    const {history} = this;
    let index = start + this.offsets[i];
    if (index >= history.length) index -= history.length;
    const a = history[index], fraction = this.blends[i];
    if (!fraction) return a;
    if (++index === history.length) index = 0;
    return a + fraction * (history[index] - a);
  }

  append(input: Float32Array, resampler: Resampler) {
    if (this.filtered.length < input.length) this.filtered = new Float32Array(input.length);
    const block = resampler.push(input, this.filtered);
    const size = this.history.length;
    const take = Math.min(input.length, size);
    const shift = input.length - take;
    const head = (this.written + shift) % size;
    const first = Math.min(take, size - head);
    this.history.set(this.filtered.subarray(shift, shift + first), head);
    if (first < take) this.history.set(this.filtered.subarray(shift + first, input.length));
    this.written += input.length;
    return block;
  }

  // Repeating vowels can align to the wrong period on the coarse grid.
  // Use a few separated samples for the initial hardware-frame search,
  // then verify the entire waveform before committing to a delay.
  private locatePhase(frame: Float32Array, span: number) {
    const size = this.history.length;
    const stride = Math.floor(frame.length / SEARCH_POINTS);
    // The first consonant may only occupy the end of this frame. Anchor
    // the sparse search on a real peak, including for sub-frame starts.
    let anchor = 0;
    for (let i = 1; i < frame.length; i++) {
      if (Math.abs(frame[i]) > Math.abs(frame[anchor])) anchor = i;
    }
    const loudest = frame[anchor];
    const minimum = Math.abs(loudest) / MAX_ECHO_GAIN;
    const last = this.written - span;
    const first = Math.max(-span, this.written - size);
    let score = 0, position: number | undefined;
    for (let start = last; start >= first; start--) {
      const head = (start + size) % size;
      const x = this.sample(head, anchor);
      if (Math.abs(x) < minimum) continue;
      let dot = x * loudest, energy = x * x;
      for (let i = 0; i < SEARCH_POINTS; i++) {
        const value = this.sample(head, i * stride);
        dot += frame[i * stride] * value;
        energy += value * value;
      }
      const current = dot * dot / energy;
      if (current > score) {
        score = current;
        position = start;
      }
    }
    return position;
  }

  match(frame: Float32Array, power: number, position: number, captured: number,
    search: "acquire" | "verify" | "track") {
    const locked = search !== "acquire";
    if (frame.length > this.offsets.length) return;
    const size = this.history.length;
    const phase = captured * this.rate % ASR_SAMPLE_RATE;
    this.grid(phase);
    const span = this.offsets[frame.length - 1] + (this.blends[frame.length - 1] ? 2 : 1);
    const align = (at: number) => Math.round((at * this.rate - phase) / ASR_SAMPLE_RATE);
    const origin = align(position);
    const radius = Math.ceil(this.rate / ASR_SAMPLE_RATE) * (locked ? 1 : 2);
    let best = 0, peak = 0, offset = 0;
    let trackedScore = 0, trackedGain = 0;

    // Check the tracked phase first. Only acquisition or a doubtful lock
    // warrants a full search. Never replace a delay on a sparse score alone.
    for (let pass = -1; pass <= 2 * radius + 1; pass++) {
      let candidate: number;
      if (pass < 0) {
        if (this.phase === undefined) continue;
        candidate = this.phase;
      } else if (pass <= 2 * radius) {
        candidate = pass - radius;
        if (candidate === this.phase) continue;
      } else {
        if (search === "track" || (locked && this.confidence >= 2 && trackedScore > .4)) break;
        const start = this.locatePhase(frame, span);
        if (start === undefined) break;
        candidate = start - origin;
      }

      const start = origin + candidate;
      if (start < this.written - size || start + span > this.written) continue;
      const head = (start + size) % size;
      let dot = 0, energy = 0;
      for (let i = 0; i < frame.length; i++) {
        const value = this.sample(head, i);
        dot += frame[i] * value;
        energy += value * value;
      }
      if (energy < frame.length * 1e-10) continue;
      const score = dot * dot / (energy * power);
      if (pass < 0) {
        trackedScore = score;
        trackedGain = dot / energy;
      }
      if (score > best && Math.abs(dot / energy) <= MAX_ECHO_GAIN) {
        best = score;
        peak = dot / energy;
        offset = candidate;
        if (best > .999999) break;
      }
    }

    if (best > .99999) {
      const shift = Math.round(offset * ASR_SAMPLE_RATE / this.rate);
      const next = origin + offset - align(position + shift);
      this.confidence = next === this.phase && Math.abs(peak - this.gain) < .001
        ? this.confidence + 1 : 1;
      this.phase = next;
      this.gain = peak;
      frame.fill(0);
      return {shift, gain: peak};
    }
    // Once the digital path is known, subtract only the predicted signal.
    // A quiet interjection must not become part of the next gain estimate.
    if (!locked || this.phase === undefined || this.confidence < 2 ||
        trackedScore < .08 || Math.abs(trackedGain / this.gain - 1) > .4) return;
    // Two voices at similar pitches can put a neighbour slightly ahead.
    // Keep the verified delay unless moving would halve the residual energy.
    if (offset !== this.phase && (this.confidence < 4 || trackedScore < .4 ||
        1 - best < .5 * (1 - trackedScore))) return;
    const head = (origin + this.phase + size) % size;
    for (let i = 0; i < frame.length; i++) frame[i] -= this.gain * this.sample(head, i);
    return {shift: 0, gain: this.gain};
  }

  clear() {
    this.history.fill(0);
    this.filtered.fill(0);
  }
}
