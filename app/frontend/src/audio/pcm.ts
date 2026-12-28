/** ASR 上行采样率（protocol：16kHz mono）。 */
export const ASR_SAMPLE_RATE = 16000;

/** Float32(-1..1) → PCM s16le 字节；超界 clip。 */
export function floatToS16le(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out;
}

// Fourth-order Butterworth before 16 kHz decimation. Keeping filter state
// across batches prevents an audible edge in each microphone packet.
class LowPass {
  private a: number;
  private b: number;
  private c: number;
  private x = 0;
  private y = 0;

  constructor(rate: number, cutoff: number, q: number) {
    const w = Math.tan(Math.PI * cutoff / rate);
    const scale = 1 / (1 + w / q + w * w);
    this.a = w * w * scale;
    this.b = 2 * (w * w - 1) * scale;
    this.c = (1 - w / q + w * w) * scale;
  }

  tick(input: number) {
    const scaled = input * this.a;
    const out = scaled + this.x;
    this.x = 2 * scaled - this.b * out + this.y;
    this.y = scaled - this.c * out;
    return out;
  }
}

/** Streaming linear interpolation with a continuous phase across transfers. */
export class Resampler {
  private pos = 0;
  private tail = 0;
  private readonly source: number;
  private readonly target: number;
  private readonly low?: LowPass;
  private readonly high?: LowPass;

  constructor(srcRate: number, dstRate: number = ASR_SAMPLE_RATE) {
    if (!(srcRate > 0 && dstRate > 0 && Number.isFinite(srcRate + dstRate))) {
      throw new Error("sample rates must be positive");
    }
    this.source = srcRate;
    this.target = dstRate;
    if (dstRate === ASR_SAMPLE_RATE && srcRate > dstRate) {
      this.low = new LowPass(srcRate, 6700, .5411961);
      this.high = new LowPass(srcRate, 6700, 1.306563);
    }
  }

  // Echo matching can retain the filtered hardware clock. Tapping the
  // existing filter avoids filtering twice or changing microphone samples.
  push(input: Float32Array, filtered?: Float32Array): Float32Array {
    const {source, target} = this;
    if (!input.length || source === target) return input;
    // Position in target-rate ticks stays integral, even at 44.1 or 22.05 kHz.
    // Accumulating a floating ratio can duplicate a boundary sample.
    const out = new Float32Array(Math.max(0, Math.ceil(((input.length - 1) * target - this.pos) / source)));
    let index = 0;
    // Interpolate as each filtered sample arrives. A negative position
    // straddles this block and the final sample of the previous one.
    let pos = this.pos, left = this.tail;
    for (let i = 0; i < input.length; i++) {
      const right = this.low && this.high ? this.high.tick(this.low.tick(input[i])) : input[i];
      if (filtered) filtered[i] = right;
      while (pos < 0) {
        out[index++] = left + (right - left) * (pos / target + 1);
        pos += source;
      }
      pos -= target;
      left = right;
    }
    this.pos = pos;
    this.tail = left;
    return out.subarray(0, index);
  }
}

/** Pack exactly one VAD frame at a time. The scratch buffer never escapes. */
export class S16leFramer {
  private readonly resampler: Resampler;
  private readonly frame: Float32Array;
  private used = 0;
  private allEcho = true;

  constructor(
    srcRate: number,
    dstRate: number = ASR_SAMPLE_RATE,
    frameMs: number = 32,
    private readonly beforeEncode?: (frame: Float32Array) => void,
  ) {
    this.resampler = new Resampler(srcRate, dstRate);
    this.frame = new Float32Array(Math.max(1, Math.round(dstRate * frameMs / 1000)));
  }

  push(input: Float32Array, echoOnly = false): Uint8Array[] {
    const samples = this.resampler.push(input);
    const frames: Uint8Array[] = [];
    let offset = 0;
    while (offset < samples.length) {
      this.allEcho &&= echoOnly;
      const take = Math.min(this.frame.length - this.used, samples.length - offset);
      this.frame.set(samples.subarray(offset, offset + take), this.used);
      offset += take;
      this.used += take;
      if (this.used === this.frame.length) {
        frames.push(this.encode(this.frame));
      }
    }
    return frames;
  }

  flush(): Uint8Array | null {
    if (!this.used) return null;
    return this.encode(this.frame.subarray(0, this.used));
  }

  private encode(frame: Float32Array) {
    // Keep the acoustic path trained even while the digital path matches.
    // A single mixed packet preserves the entire frame for subtraction.
    this.beforeEncode?.(frame);
    const pcm = this.allEcho ? new Uint8Array(frame.length * 2) : floatToS16le(frame);
    this.allEcho = true;
    this.used = 0;
    return pcm;
  }
}

/** s16le 字节流 → Float32(-1..1)；奇数尾字节丢弃。 */
export function s16leToFloat32(pcm: Uint8Array): Float32Array {
  const n = Math.floor(pcm.byteLength / 2);
  const out = new Float32Array(n);
  const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
  for (let i = 0; i < n; i++) {
    out[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return out;
}

/** Count only trailing near-silence in an aligned s16le packet. Inspect the
 * original samples before volume adjustment, never the player's gain. */
export function trailingQuietSamples(pcm: Uint8Array): number {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const end = pcm.byteLength - pcm.byteLength % 2;
  let offset = end;
  // The gateway uses this same ±24 threshold, just below −62 dBFS.
  while (offset >= 2 && Math.abs(view.getInt16(offset - 2, true)) <= 24) offset -= 2;
  return (end - offset) / 2;
}
