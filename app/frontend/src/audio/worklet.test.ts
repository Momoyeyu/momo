import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {expect, it} from 'vitest';

import {voiceInterpolation} from "./voiceInterpolation";

function worklet(rate = 24000, source = rate, duplex = false) {
  let Processor!: new (options: AudioWorkletNodeOptions) => {
    port: {onmessage: (event: {data: unknown}) => void};
    process: (_input: unknown, output: Float32Array[][]) => boolean;
  };
  const messages: {type: string; sequence: number; rms?: number; samples?: Float32Array; firstFrame?: number}[] = [];
  runInNewContext(readFileSync(new URL('../../public/worklets/pcm-player.js', import.meta.url), 'utf8'), {
    AudioWorkletProcessor: class {port = {postMessage: (message: typeof messages[number]) => messages.push(message)};},
    registerProcessor: (_name: string, value: typeof Processor) => {Processor = value;},
    sampleRate: rate, Float32Array, Math,
  });
  const processor = new Processor({processorOptions: {...voiceInterpolation(source, rate), duplex}});
  const send = (data: object) => processor.port.onmessage({data});
  let sequence = 0;
  return {
    messages,
    drains: () => messages.filter(message => message.type === 'drain'),
    push: (samples: Float32Array) => send({type: 'push', sequence: ++sequence, samples}),
    pause: (paused: boolean) => send({type: 'pause', paused}),
    clear: () => send({type: 'clear'}),
    sync: () => send({type: "sync"}),
    reference: (enabled: boolean) => send({type: 'reference',enabled}),
    audible: (enabled: boolean) => send({type: 'audible', enabled}),
    render(size = 128) {
      const out = new Float32Array(size);
      expect(processor.process([], [[out]])).toBe(true);
      return out;
    },
  };
}

function tone(hz: number, length: number, rate = 24000) {
  return Float32Array.from({length}, (_, i) => .36 * Math.sin(2 * Math.PI * hz * i / rate + 1));
}

const peak = (a: Float32Array) => a.reduce((p, x) => Math.max(p, Math.abs(x)), 0);
const rms = (a: Float32Array) => Math.sqrt(a.reduce((sum, x) => sum + x * x, 0) / a.length);

it('is silent and sends no meter or drain traffic while idle', () => {
  const voice = worklet();
  for (let i = 0; i < 100; i++) expect(peak(voice.render())).toBe(0);
  expect(voice.messages).toEqual([]);
});

it.each([1, 128])('drains a %i-sample utterance exactly once after a bounded startup', length => {
  const voice = worklet();
  voice.push(new Float32Array(length).fill(.5));
  for (let i = 0; i < 6; i++) voice.render();
  expect(voice.drains()).toEqual([{type: 'drain', sequence: 1}]);
});

it('preserves the entire PCM cursor and releases the old level on pause', () => {
  const voice = worklet();
  voice.push(tone(251, 2048));
  const first = voice.render(768);
  voice.pause(true);
  const down = voice.render();
  expect(down[0]).toBeCloseTo(first.at(-1)!, 2);
  expect(peak(down.subarray(100))).toBe(0);
  expect(peak(voice.render())).toBe(0);
  voice.pause(false);
  expect(voice.render(1279)[0]).toBeCloseTo(0, 3);
  expect(voice.drains()).toEqual([]);
  voice.render();
  expect(voice.drains()).toEqual([{type: 'drain', sequence: 1}]);
});

it('reports only the last consumed push and never plays discarded samples', () => {
  const voice = worklet();
  voice.push(tone(445, 2048));
  const first = voice.render(768);
  voice.clear();
  const down = voice.render();
  expect(down[0]).toBeCloseTo(first.at(-1)!, 2);
  expect(peak(down.subarray(100))).toBe(0);
  voice.push(new Float32Array(1024));
  voice.push(new Float32Array(1024));
  expect(peak(voice.render(2048))).toBe(0);
  expect(voice.drains()).toEqual([{type: 'drain', sequence: 3}]);
});

it('buffers only tiny starts, survives packet jitter and has no seams between PCM chunks', () => {
  const source = tone(377, 4096);
  const whole = worklet(), stream = worklet();
  whole.push(source);
  stream.push(source.subarray(0, 80));
  expect(peak(stream.render())).toBe(0);
  expect(peak(stream.render())).toBe(0);
  expect(stream.drains()).toEqual([]);
  for (let i = 80; i < source.length; i += 33) stream.push(source.subarray(i, i + 33));
  for (let i = 0; i < 32; i++) {
    const reference = whole.render();
    if (i === 0) expect(peak(reference)).toBeGreaterThan(.2);
    expect(stream.render()).toEqual(reference);
  }
  expect(stream.drains()).toEqual([{type: 'drain', sequence: 123}]);
});

it.each([16000, 22050, 24000, 32000, 44100, 48000])('measures onset within 16 ms and smooths a hard edge at %i Hz', rate => {
  const voice = worklet(rate);
  const input = tone(237, rate / 2, rate);
  voice.push(input);
  const start = voice.render(Math.floor(.016 * rate));
  expect(voice.messages[0]?.rms).toBeGreaterThan(.05);
  expect(Math.abs(start[0])).toBeLessThan(.001);
  const remaining = voice.render(input.length - start.length);
  expect(Math.abs(remaining.at(-1)!)).toBeLessThan(.001);
  expect(voice.drains()).toHaveLength(1);
});

it.each([16000, 22050, 24000, 32000, 44100, 48000])('removes sub-bass offsets without thin vowels or harsh sibilants at %i Hz', rate => {
  const gainDb = (hz: number) => {
    const voice = worklet(rate);
    const samples = tone(hz, rate, rate);
    voice.push(samples);
    const out = voice.render(rate);
    const from = Math.ceil(.1 * rate), to = Math.floor(.9 * rate);
    return 20 * Math.log10(rms(out.subarray(from, to)) / rms(samples.subarray(from, to)));
  };
  expect(gainDb(10)).toBeLessThan(-25);
  expect(Math.abs(gainDb(150))).toBeLessThan(.1);
  expect(gainDb(2400)).toBeGreaterThan(.75);
  expect(gainDb(2400)).toBeLessThan(1.5);
  expect(Math.abs(gainDb(7200))).toBeLessThan(.3);
});

it('keeps a full-scale signal finite and below the output ceiling', () => {
  const voice = worklet();
  voice.push(Float32Array.from({length: 2048}, (_, i) => i % 16 < 8 ? 1 : -1));
  const out = voice.render(2048);
  expect(peak(out)).toBeGreaterThan(.7);
  expect(peak(out)).toBeLessThan(.95);
});

it('coalesces delayed 16 ms packets without dropping or repeating a single frame', () => {
  const source = tone(371, 24 * 128 * 20);
  const whole = worklet(), delayed = worklet();
  whole.push(source);
  const arrival = [0, 5, 8, 10, 14, 17, 21, 23];
  let sent = 0;
  let leading = 0;
  for (let i = 0; i < source.length / 128 + 5; i++) {
    if (arrival.includes(i % 24) && sent < source.length) {
      delayed.push(source.subarray(sent, sent + 384));
      sent += 384;
    }
    const out = delayed.render();
    if (!peak(out) && i < 5) leading++;
    else expect(out).toEqual(whole.render());
  }
  expect(leading).toBeLessThanOrEqual(5);
  expect(delayed.drains()).toEqual([{type:'drain', sequence:160}]);
});

it('controls sustained loud vowels without flattening peaks into new harmonics', () => {
  const voice = worklet();
  // Stress the presence band at nearly full scale, with an integer cycle period.
  const rate = 24000, period = 10;
  voice.push(tone(rate / period, rate).map(x => x * 2.75));
  const steady = voice.render(rate).subarray(rate / 2);
  const harmonic = (n: number) => {
    let a = 0, b = 0;
    for (let i = 0; i < steady.length; i++) {
      const phase = 2 * Math.PI * n * i / period;
      a += steady[i] * Math.sin(phase);
      b += steady[i] * Math.cos(phase);
    }
    return Math.hypot(a, b);
  };
  expect(peak(steady)).toBeGreaterThan(.75);
  expect(peak(steady)).toBeLessThan(.86);
  expect(harmonic(3) / harmonic(1)).toBeLessThan(.001); // third harmonic below −60 dBc
});

it('preserves attack and metering after replacing a loud interrupted voice with quiet PCM', () => {
  const voice = worklet();
  voice.push(tone(2400, 8192).map(x => x * 2.75));
  voice.render(819);
  voice.clear();
  voice.push(tone(2400, 8192).map(x => x / 9));
  const start = voice.render(320);
  expect(voice.messages.at(-1)).toMatchObject({type:'rms', sequence:2});
  const quiet = worklet();
  quiet.push(tone(2400, 8192).map(x => x / 9));
  expect(start.subarray(72)).toEqual(quiet.render(320).subarray(72));
});

it('lifts only sustained, variable, quiet speech and clears compensation on stop', () => {
  const input = tone(213, 48000);
  const varying = input.map((x,i) => x * (Math.floor(i / 2300) % 2 ? .17 : .42));
  const voice = worklet();
  voice.push(varying);
  const processed = voice.render(varying.length);
  const gain = (from:number, to:number) => 20 * Math.log10(
    rms(processed.subarray(from,to)) / rms(varying.subarray(from,to)),
  );
  expect(Math.abs(gain(1000, 8000))).toBeLessThan(.15);
  const late = gain(32000,45000);
  expect(late).toBeGreaterThan(2);
  expect(late).toBeLessThan(4.6);
  voice.push(varying);
  voice.render(32000);
  voice.clear();
  voice.render();
  voice.push(varying);
  expect(voice.render(1000)).toEqual(processed.subarray(0,1000));
});

it.each([16000, 22050, 24000, 32000, 44100, 48000])(
  'narrows the speech level gap without changing the timing or accent at %i Hz', rate => {
    // Identical syllables at different input levels. The loud version stays
    // below the peak guard so this measures speech gain, not clipping.
    const n = Math.round(rate * .025);
    const sample = tone(273, 80 * n, rate).map((x, i) => x * (Math.floor(i / (4 * n)) % 2 ? .53 : 1.65));
    const soft = sample.map(x => x * .28);
    const play = (input: Float32Array) => {
      const p = worklet(rate);
      p.push(input);
      const output = p.render(input.length);
      expect(p.drains()).toHaveLength(1);
      expect(peak(p.render())).toBe(0);
      return output;
    };
    const louder = play(sample), quieter = play(soft);
    const db = (a: Float32Array, b: Float32Array) => 20 * Math.log10(rms(a) / rms(b));
    // First consonant and ordinary early playback are left alone.
    expect(Math.abs(db(louder.slice(n, 3 * n), sample.slice(n, 3 * n)))).toBeLessThan(.15);
    expect(db(louder.slice(40 * n), sample.slice(40 * n))).toBeLessThan(-3);
    expect(db(louder.slice(40 * n), sample.slice(40 * n))).toBeGreaterThan(-6.2);
    expect(db(louder.slice(40 * n), quieter.slice(40 * n))).toBeLessThan(5);
    // Compare a stressed syllable with its own quiet neighbour.
    const accent = (x: Float32Array) => db(x.slice(64 * n, 68 * n), x.slice(68 * n, 72 * n));
    expect(Math.abs(accent(louder) - accent(sample))).toBeLessThan(.4);
  },
);

it('cannot carry a loud line’s trim over a clear or a completed turn', () => {
  const loud = tone(257, 48000).map((v, i) => v * (i % 4800 < 2100 ? 1.7 : .44));
  const next = tone(220, 9000).map(v => v * .23);
  const clean = worklet();
  clean.push(next);
  const expected = clean.render(next.length);
  for (const interrupt of [true, false]) {
    const voice = worklet();
    voice.push(loud);
    voice.render(interrupt ? 32800 : loud.length);
    if (interrupt) voice.clear();
    voice.render(128);
    voice.push(next);
    expect(voice.render(next.length)).toEqual(expected);
  }
});

it('applies the same gain to fragmented and whole speech on the device clock', () => {
  const samples = tone(290, 44100, 22050).map((x, i) => x * (i % 4600 < 2350 ? 1.52 : .4));
  const whole = worklet(48000, 22050), stream = worklet(48000, 22050);
  whole.push(samples);
  const a = whole.render(96000);
  const b = new Float32Array(a.length);
  let sent = 0;
  for (let i = 0; i < b.length; i += 128) {
    if (sent < samples.length && sent * 48000 / 22050 < i + 2400) {
      stream.push(samples.subarray(sent, sent + 2047));
      sent += 2047;
    }
    b.set(stream.render(), i);
  }
  expect(b.every((v, i) => v === a[i])).toBe(true);
  expect(stream.drains()).toHaveLength(1);
});

it('keeps constant room tone and the noise floor at unity', () => {
  for (const amplitude of [.04,.002]) {
    const voice = worklet();
    const noise = tone(300,48000).map(x => x * amplitude / .36);
    voice.push(noise);
    const out = voice.render(noise.length);
    const ratio = rms(out.subarray(24000,47000)) / rms(noise.subarray(24000,47000));
    expect(Math.abs(20 * Math.log10(ratio))).toBeLessThan(.1);
  }
});


it('sends only the rendered waveform to an active microphone', () => {
  const original = worklet(), voice = worklet();
  const input = tone(421, 2048);
  original.push(input);
  voice.push(input);
  voice.reference(true);
  const mix = new Float32Array(2048);
  for (let i = 0; i < 16; i++) {
    const frame = voice.render();
    expect(frame).toEqual(original.render());
    mix.set(frame, i*128);
  }
  const packets = voice.messages.filter(event => event.type === 'reference');
  const joined = Float32Array.from(packets.flatMap(event => [...event.samples!]));
  expect(joined).toEqual(mix);
  expect(packets.map(packet => packet.firstFrame)).toEqual(packets.map((_, i) => i * 288));
  expect(original.messages.every(event => event.type !== 'reference')).toBe(true);
  expect(voice.messages.at(-1)?.type).toBe('drain');
  voice.reference(false);
  voice.push(input);
  voice.render(2048);
  expect(voice.messages.filter(event => event.type === 'reference')).toHaveLength(packets.length);
});

it("counts idle render frames between separate utterances", () => {
  const voice = worklet();
  voice.reference(true);
  voice.push(tone(440, 1024));
  voice.render(1024);
  voice.render(4096);
  voice.push(tone(310, 1024));
  voice.render(1024);
  const packets = voice.messages.filter(message => message.type === "reference");
  expect(packets[4].firstFrame).toBe(5120);
});

it.each([16000, 44100, 48000, 96000])('capture batches exact input at %i Hz and stays silent', rate => {
  let Mic!: new () => {process: (inputs: Float32Array[][]) => boolean};
  const messages: Float32Array[] = [];
  runInNewContext(readFileSync(new URL('../../public/worklets/microphone.js', import.meta.url),'utf8'), {
    AudioWorkletProcessor: class {port = {postMessage: (data: Float32Array, transfer: ArrayBuffer[]) => {
      expect(transfer[0]).toBe(data.buffer);
      messages.push(data);
    }};},
    registerProcessor: (_: string, value: typeof Mic) => {Mic = value;},
    sampleRate: rate, Float32Array, Math,
  });
  const mic = new Mic();
  expect(mic.process([])).toBe(true);
  const chunk = Math.round(rate * .016);
  const input = tone(517, chunk * 5, rate);
  for (let i = 0; i < input.length; i+=129) mic.process([[input.subarray(i, i + 129)]]);
  expect(messages.length).toBe(5);
  expect(Float32Array.from(messages.flatMap(xs => [...xs]))).toEqual(input);
});

it.each([[22050, 48000], [32000, 48000], [22050, 44100], [24000, 44100], [32000, 96000]])(
  "renders %i Hz speech on a %i Hz mic clock without missing or repeated frames",
  (source, target) => {
    const pcm = tone(431, source, source);
    const whole = worklet(target, source), fragmented = worklet(target, source);
    whole.push(pcm);
    let i = 0;
    const render = new Float32Array(target);
    for (let offset = 0; offset < pcm.length; offset += 123) {
      fragmented.push(pcm.subarray(offset, offset + 123));
      i++;
    }
    const expected = whole.render(target);
    for (let at = 0; at < target; at += 128) {
      render.set(fragmented.render(Math.min(128, target - at)), at);
    }
    expect(render.every((v, k) => v === expected[k])).toBe(true);
    expect(fragmented.drains()).toEqual([{type: 'drain', sequence: i}]);
    expect(peak(fragmented.render(512))).toBe(0);
    fragmented.push(pcm);
    expect(fragmented.render(target).every((v, k) => v === expected[k])).toBe(true);
  }
);

it.each([22050, 32000])("preserves voice timbre and rejects imaging when upsampling %i Hz", source => {
  const target = 48000;
  const hz = 7800;
  const stream = worklet(target, source);
  const native = worklet(target);
  stream.push(tone(hz, source, source));
  native.push(tone(hz, target, target));
  const actual = stream.render(target).subarray(4800,43200);
  const ideal = native.render(target).subarray(4800,43200);
  const relative = 20 * Math.log10(rms(actual) / rms(ideal));
  expect(Math.abs(relative)).toBeLessThan(.03);
  const error = actual.map((sample, i) => sample - ideal[i]);
  expect(rms(error) / rms(ideal)).toBeLessThan(.002);
});

it("discards interpolation history when a voice is interrupted", () => {
  const stream = worklet(48000, 22050);
  const original = tone(1130, 1800, 22050);
  stream.push(original);
  stream.render(485);
  stream.clear();
  stream.render(256);
  stream.push(new Float32Array(1000));
  expect(peak(stream.render(2400))).toBe(0);
  expect(stream.drains()).toEqual([{type:"drain", sequence:2}]);
});

it("primes a late microphone with at most 450 ms of actually rendered speech", () => {
  const voice = worklet(48000, 32000, true);
  voice.push(tone(348, 32000, 32000));
  const audio = new Float32Array(25600);
  for (let i = 0; i < audio.length; i += 128) audio.set(voice.render(), i);
  const references = () => voice.messages.filter(x => x.type === "reference");
  expect(references()).toHaveLength(0);
  voice.reference(true);
  const first = references()[0];
  expect(first.firstFrame).toBe(4000);
  expect(first.samples).toEqual(audio.slice(4000));
  voice.render(576);
  expect(references()[1].firstFrame).toBe(audio.length);
  voice.reference(false);
  voice.reference(true);
  expect(references()).toHaveLength(2);
});

it.each(["clear", "drain", "pause", "mute"])("forgets pre-roll on %s", state => {
  const voice = worklet(48000, 48000, true);
  voice.push(tone(441, 3072, 48000));
  voice.render(1536);
  if (state === "clear") voice.clear();
  if (state === "drain") voice.render(1536);
  if (state === "pause") voice.pause(true);
  if (state === "mute") {
    voice.audible(false);
    voice.render(576);
    voice.audible(true);
  }
  voice.reference(true);
  expect(voice.messages.filter(x => x.type === "reference")).toHaveLength(0);
});

it("acknowledges only queued PCM on request, before the first frame", () => {
  const voice = worklet(48000, 32000, true);
  voice.push(tone(432, 16001, 32000));
  expect(voice.messages).toEqual([]);
  voice.sync();
  expect(voice.messages).toEqual([{type:"queued", sequence:1, frames:24002}]);
  voice.clear();
  voice.sync();
  expect(voice.messages.at(-1)).toEqual({type:"queued", sequence:1, frames:0});
});
