import { describe, expect, it } from "vitest";
import {
  ASR_SAMPLE_RATE,
  Resampler,
  S16leFramer,
  floatToS16le,
  s16leToFloat32,
  trailingQuietSamples,
} from "./pcm";

describe("floatToS16le / s16leToFloat32", () => {
  it("roundtrips within quantization error", () => {
    const input = new Float32Array([0, 0.5, -0.5, 0.25, -0.25, 0.001]);
    const back = s16leToFloat32(floatToS16le(input));
    expect(back.length).toBe(input.length);
    for (let i = 0; i < input.length; i++) {
      expect(back[i]).toBeCloseTo(input[i], 4);
    }
  });

  it("clips out-of-range samples to s16 bounds", () => {
    const pcm = floatToS16le(new Float32Array([2, -2]));
    const view = new DataView(pcm.buffer);
    expect(view.getInt16(0, true)).toBe(0x7fff);
    expect(view.getInt16(2, true)).toBe(-0x8000);
  });

  it("writes little-endian bytes", () => {
    const pcm = floatToS16le(new Float32Array([1]));
    expect(pcm[0]).toBe(0xff);
    expect(pcm[1]).toBe(0x7f);
  });

  it("s16leToFloat32 drops a dangling odd byte", () => {
    expect(s16leToFloat32(new Uint8Array([1, 0, 2])).length).toBe(1);
  });
});

describe("Resampler", () => {
  it("decimates 3x (48k→16k) to roughly a third of the input", () => {
    const r = new Resampler(48000, ASR_SAMPLE_RATE);
    const out = r.push(new Float32Array(4800)); // 100ms @48k
    expect(Math.abs(out.length - 1600)).toBeLessThanOrEqual(2);
  });

  it("decimates 2x (32k→16k) to roughly half the input", () => {
    const r = new Resampler(32000, 16000);
    const out = r.push(new Float32Array(2000));
    expect(Math.abs(out.length - 1000)).toBeLessThanOrEqual(2);
  });

  it("produces the same total length whether fed whole or split", () => {
    const input = new Float32Array(4800);
    for (let i = 0; i < input.length; i++) input[i] = Math.sin(i / 10);
    const whole = new Resampler(48000, 16000).push(input).length;

    const split = new Resampler(48000, 16000);
    let n = 0;
    for (let off = 0; off < input.length; off += 777) {
      n += split.push(input.subarray(off, off + 777)).length;
    }
    expect(Math.abs(n - whole)).toBeLessThanOrEqual(1);
  });

  it.each([[22050, 64], [44100, 100], [48000, 137], [16000, 57]])(
    "keeps the exact sample count across a block boundary at %i Hz",
    (rate, chunk) => {
      for (const length of [442, rate + 1, rate + 137]) {
        const input = Float32Array.from({length}, (_, i) => Math.cos(i * .73) * .3);
        const whole = new Resampler(rate).push(input);
        const resampler = new Resampler(rate);
        const parts: number[] = [];
        for (let i = 0; i < input.length; i += chunk) {
          parts.push(...resampler.push(input.subarray(i, i + chunk)));
        }
        expect(parts).toHaveLength(whole.length);
        expect(whole.every((value, i) => value === parts[i])).toBe(true);
      }
    },
  );

  it("interpolates linearly between samples", () => {
    // 2k→1k（step 2）：斜坡 0,1,2,3,4 → 输出取 0,2 位置的值。
    const r = new Resampler(2000, 1000);
    const out = r.push(new Float32Array([0, 1, 2, 3, 4]));
    expect(out.length).toBe(2);
    expect(out[0]).toBe(0);
    expect(out[1]).toBe(2);
  });
});

describe("S16leFramer", () => {
  it("only silences frames made entirely of verified loopback, including a partial tail", () => {
    const observed: number[] = [];
    const framer = new S16leFramer(16000, 16000, 32, frame => observed.push(frame.length));
    const packet = (n: number) => new Float32Array(n).fill(.25);
    framer.push(packet(256), true);
    const [mixed, unverified] = framer.push(packet(256 + 512), false);
    expect(mixed.some(Boolean)).toBe(true);
    expect(unverified.some(Boolean)).toBe(true);
    const [copy] = framer.push(packet(600), true);
    expect(copy.some(Boolean)).toBe(false);
    const [talk] = framer.push(packet(424));
    expect(talk.some(Boolean)).toBe(true);
    framer.push(packet(80), true);
    expect(framer.flush()).toEqual(new Uint8Array(160));
    framer.push(packet(20));
    expect(framer.flush()!.some(Boolean)).toBe(true);
    expect(observed).toEqual([512, 512, 512, 512, 80, 20]);
  });

  it("does not carry a verified packet across an overlapping player frame", () => {
    const framer = new S16leFramer(16000, 16000, 32);
    framer.push(new Float32Array(128).fill(.02));
    const [overlap, pure] = framer.push(new Float32Array(1024).fill(.1), true);
    expect(overlap.some(Boolean)).toBe(true);
    expect(pure.some(Boolean)).toBe(false);
    expect(framer.flush()).toEqual(new Uint8Array(256));
  });

  it("emits fixed-length s16le frames and flushes the remainder", () => {
    // 16k→16k，50ms/帧 = 800 samples = 1600B。
    const f = new S16leFramer(16000, 16000, 50);
    const frames = f.push(new Float32Array(2000));
    // 同采样率直接分帧，末尾 400 个采样全部保留。
    expect(frames.length).toBe(2);
    for (const frame of frames) expect(frame.byteLength).toBe(1600);

    const tail = f.flush();
    expect(tail).not.toBeNull();
    expect(tail!.byteLength % 2).toBe(0);
    expect(tail!.byteLength).toBeLessThan(1600);
    expect(tail!.byteLength).toBeGreaterThan(0);
    expect(f.flush()).toBeNull();
  });

  it("resamples then frames: 48k input → 16k 50ms frames", () => {
    const f = new S16leFramer(48000, 16000, 50); // 自定义 50 ms
    const frames = f.push(new Float32Array(4800)); // 100ms @48k → 1600 @16k
    expect(frames.length).toBe(2);
    for (const frame of frames) expect(frame.byteLength).toBe(1600);
    expect(f.flush()).toBeNull();
  });

  it("carries partial frames across pushes", () => {
    const f = new S16leFramer(16000, 16000, 10); // 160 samples/帧 = 320B
    expect(f.push(new Float32Array(100)).length).toBe(0);
    const frames = f.push(new Float32Array(200));
    // 累计 300 samples → 1 帧 + 140 残余。
    expect(frames.length).toBe(1);
    expect(frames[0].byteLength).toBe(320);
    const tail = f.flush();
    expect(tail!.byteLength).toBe(140 * 2);
  });
});


it.each([44100, 48000, 96000])("preserves microphone samples across irregular %i Hz capture transfers", rate => {
  const samples = Float32Array.from({length: rate}, (_, i) => .5 * Math.sin(2 * Math.PI * 512 * i / rate));
  const f = new S16leFramer(rate);
  const frames: Uint8Array[] = [];
  for (let i = 0; i < samples.length; i += 97) frames.push(...f.push(samples.subarray(i, i+97)));
  expect(frames).toHaveLength(31);
  expect(frames.every(frame => frame.byteLength === 1024)).toBe(true);
  const bytes = Uint8Array.from([...frames, f.flush()!].flatMap(frame => [...frame]));
  expect(bytes.byteLength).toBe(32000);
  const pcm = s16leToFloat32(bytes);
  const expected = new Resampler(rate).push(samples);
  expect(Math.max(...pcm.map((x,i) => Math.abs(x-expected[i])))).toBeLessThan(.0001);
});

it("resamples without folding ultrasonic hiss into the voice band", () => {
  function energy(hz: number) {
    const x = Float32Array.from({length: 48000}, (_, i) => .25 * Math.sin(2 * Math.PI * hz * i / 48000));
    const out = new Resampler(48000).push(x).subarray(100);
    return Math.sqrt(out.reduce((sum,t) => sum+t*t, 0)/out.length);
  }
  expect(energy(1000)).toBeCloseTo(Math.SQRT1_2 * .25,3);
  expect(energy(14000)).toBeLessThan(.006);
});

it("keeps one full 16 kHz frame without waiting for another input sample", () => {
  const frame = new S16leFramer(16000);
  expect(frame.push(new Float32Array(512))[0]).toHaveLength(1024);
  expect(frame.flush()).toBeNull();
});

describe("trailingQuietSamples", () => {
  it("respects signed little-endian thresholds, offsets, and logical view boundaries", () => {
    const raw = Uint8Array.of(0, 25, 0, 24, 0, 232, 255, 0, 0, 231, 255);
    expect(trailingQuietSamples(raw.subarray(1, 9))).toBe(3);
    expect(trailingQuietSamples(raw.subarray(1))).toBe(0);
    expect(trailingQuietSamples(raw.subarray(1, 2))).toBe(0);
    expect(trailingQuietSamples(raw.subarray(3, 8))).toBe(2);
    expect(trailingQuietSamples(new Uint8Array())).toBe(0);
    expect(trailingQuietSamples(Uint8Array.of(0, 128))).toBe(0);
  });
});
