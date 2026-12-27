import {MAX_ECHO_GAIN} from "./outputClock";

// Test for sample-identical copies on a shared device clock. On Windows a
// media stream can start mid-word or insert silence while it catches up.
// After filtering, both edges leak into adjacent recognition frames.
const EPSILON = 1.25e-7; // Float32 rounding when inferring a fixed gain.
const MIN_SPAN = 24;
const PADDING = 8;
// Periodic signals can have thousands of plausible positions. Spend a
// bounded number of full scans per packet, then let the normal AEC decide.
const MAX_SEARCHES = 3;
const MAX_CHECKS = 8;

export class DigitalLoopback {
  private readonly history: Float32Array;
  private written = 0;
  private next?: number;
  private gain = 0;
  private searches = 0;
  private checks = 0;

  constructor(capacity: number) {
    this.history = new Float32Array(capacity);
  }

  append(input: Float32Array) {
    const size = this.history.length;
    const take = Math.min(size, input.length);
    const start = input.length - take;
    const head = (this.written + start) % size;
    const count = Math.min(take, size - head);
    this.history.set(input.subarray(start, start + count), head);
    if (count < take) this.history.set(input.subarray(start + count));
    this.written += input.length;
  }

  /** Copy only rendered output, in playback order. No matcher state or mic samples. */
  recent(limit: number) {
    const size = this.history.length;
    const length = Math.min(this.written, size, limit);
    const start = (this.written - length) % size;
    const tail = new Float32Array(length);
    const first = Math.min(length, size - start);
    tail.set(this.history.subarray(start, start + first));
    if (first < length) tail.set(this.history.subarray(0, length - first), first);
    return tail;
  }

  clear() {
    this.history.fill(0);
    this.written = 0;
    this.next = undefined;
    this.gain = 0;
  }

  private same(input: Float32Array, from: number, end: number, at: number, gain: number) {
    let j = at % this.history.length;
    for (let i = from; i < end; i++) {
      if (!(Math.abs(input[i] - this.history[j] * gain) <= EPSILON)) return false;
      if (++j === this.history.length) j = 0;
    }
    return true;
  }

  private locate(input: Float32Array, from: number, end: number) {
    const size = this.history.length;
    const last = this.written - (end - from);
    const first = Math.max(0, this.written - size);
    if (this.next !== undefined && this.next >= first && this.next <= last &&
        this.same(input, from, end, this.next, this.gain)) return this.next;
    if (end - from < MIN_SPAN || ++this.searches > MAX_SEARCHES) return;
    let anchor = from;
    for (let i = from + 1; i < end; i++) {
      if (Math.abs(input[i]) > Math.abs(input[anchor])) anchor = i;
    }
    const peak = input[anchor];
    if (Math.abs(peak) < 1e-5) return;
    const minimum = Math.abs(peak) / MAX_ECHO_GAIN;
    for (let at = last; at >= first; at--) {
      const x = this.history[(at + anchor - from) % size];
      if (Math.abs(x) < minimum) continue;
      const scale = peak / x;
      if (Math.abs(input[from] - this.history[at % size] * scale) > EPSILON ||
          Math.abs(input[end - 1] - this.history[(at + end - from - 1) % size] * scale) > EPSILON) continue;
      if (++this.checks > MAX_CHECKS) break;
      if (this.same(input, from, end, at, scale)) {
        this.gain = scale;
        return at;
      }
    }
  }

  matches(input: Float32Array) {
    this.searches = this.checks = 0;
    let start = 0, quiet = 0;
    for (let i = 0; i <= input.length; i++) {
      if (i < input.length && input[i] === 0) {
        quiet++;
        continue;
      }
      // Only exact zeros split a packet. Even the quietest nonzero input
      // must match, and a single mismatch rejects the entire packet.
      if (quiet >= PADDING || i === input.length) {
        const end = i - quiet;
        if (end > start) {
          const at = this.locate(input, start, end);
          if (at === undefined) {
            this.next = undefined;
            return false;
          }
          this.next = at + end - start;
        }
        start = i;
      }
      quiet = 0;
    }
    return true;
  }
}
