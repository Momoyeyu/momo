import {afterEach, expect, it, vi} from "vitest";
import {S16leFramer, s16leToFloat32} from "./pcm";
import {EchoReference, observeOutput, playedVoice} from "./echoReference";
import {DigitalLoopback} from "./digitalLoopback";

afterEach(() => vi.restoreAllMocks());

function sound(size: number, seed: number) {
  let previous = 0;
  return Float32Array.from({length: size}, () => {
    seed = Math.imul(1664525, seed) + 1013904223 | 0;
    previous = .72 * previous + .12 * (seed / 0x80000000);
    return previous;
  });
}

function power(signal: Float32Array) {
  return signal.reduce((sum, x) => sum + x*x, 0);
}

it.each([0, 1, 37, 1806, 4519, 6003])("attenuates only delayed game audio at lag %i", lag => {
  const echo = new EchoReference();
  const ref = sound(9503, 12);
  echo.append(ref.subarray(0, 4271), 16000);
  echo.append(ref.subarray(4271), 16000);
  const start = ref.length - lag - 512;
  const input = ref.slice(start, start + 512).map(v => -.27 * v);
  const before = power(input);
  echo.reduce(input);
  expect(power(input)).toBeLessThan(before * .0001);
});

it("preserves a quiet player over strong playback and leaves uncorrelated speech unchanged", () => {
  const echo = new EchoReference();
  const ref = sound(6000, 7);
  const voice = sound(512, 99);
  const doubleTalk = voice.map((x, i) => x * .25 + ref[2248 + i] * .66);
  echo.append(ref, 16000);
  echo.reduce(doubleTalk);
  const residue = doubleTalk.map((x, i) => x - voice[i] * .25);
  expect(power(residue)).toBeLessThan(power(voice) * .25 ** 2 * .08);
  const direct = voice.slice();
  echo.reduce(direct);
  expect(direct).toEqual(voice);
});

it("stops reporting on the last mic close, rejects stale and disconnected playback", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(50);
  const port = {postMessage:vi.fn()} as unknown as MessagePort;
  const remove = observeOutput(port);
  const a = new EchoReference(), b = new EchoReference();
  const pcm = sound(512, 27);
  const residual = (mic: EchoReference) => {
    const data = pcm.slice();
    mic.reduce(data);
    return power(data);
  };
  try {
    expect(port.postMessage).not.toHaveBeenCalled();
    a.start();
    b.start();
    expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({type:"reference", enabled:true});
    playedVoice(port, pcm, 16000);
    expect(residual(a)).toBe(0);
    a.stop();
    expect(residual(a)).toEqual(power(pcm));
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    expect(residual(b)).toBe(0);
    now.mockReturnValue(800);
    expect(residual(b)).toEqual(power(pcm));
    b.stop();
    expect(port.postMessage).toHaveBeenLastCalledWith({type:"reference", enabled:false});
    remove();
    b.start();
    playedVoice(port, pcm, 16000);
    expect(residual(b)).toEqual(power(pcm));
  } finally {
    remove();
    a.stop();
    b.stop();
  }
});

it("subscribes a new player while capture is already running", () => {
  const mic = new EchoReference();
  const port = {postMessage:vi.fn()} as unknown as MessagePort;
  mic.start();
  const remove = observeOutput(port);
  try {
    expect(port.postMessage).toHaveBeenCalledWith({type:"reference", enabled:true});
    remove();
    mic.stop();
    expect(port.postMessage).toHaveBeenCalledTimes(1);
  } finally {
    remove();
    mic.stop();
  }
});

it("matches a speaker tail after a fast mic restart without muting fresh speech", () => {
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  const port = {postMessage:vi.fn()} as unknown as MessagePort;
  const release = observeOutput(port);
  const a = new EchoReference(), b = new EchoReference();
  const played = sound(48000, 3);
  const tail = played.slice(-4800);
  try {
    a.start(48000);
    playedVoice(port, played, 48000, 0);
    a.stop();
    expect(a.isLoopback(tail)).toBe(false);
    now.mockReturnValue(170);
    b.start(48000);
    expect(b.isLoopback(played.slice(0,768))).toBe(false);
    expect(b.isLoopback(tail.map(v => .58 * v))).toBe(true);
    const quiet = sound(tail.length, 11).map(x => x * .12);
    expect(b.isLoopback(tail.map((x,i) => x * .58 + quiet[i]))).toBe(false);
    const user = sound(512, 8);
    const frame = user.slice();
    b.reduce(frame);
    expect(frame).toEqual(user);
    b.stop();
    now.mockReturnValue(560);
    a.start(48000);
    expect(a.isLoopback(tail)).toBe(false);
  } finally {
    a.stop();
    b.stop();
    release();
  }
});

it.each(["expiry", "disposal", "rate"])("drops the restart reference on %s", reason => {
  vi.useFakeTimers();
  const port = {postMessage:vi.fn()} as unknown as MessagePort;
  const release = observeOutput(port);
  const mic = new EchoReference();
  const played = sound(4096, 93);
  try {
    mic.start(48000);
    playedVoice(port, played, 48000, 0);
    mic.stop();
    if (reason === "expiry") vi.advanceTimersByTime(451);
    if (reason === "disposal") release();
    mic.start(reason === "rate" ? 44100 : 48000);
    expect(mic.isLoopback(played)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    mic.stop();
    release();
    vi.useRealTimers();
  }
});

it.each([384, 992])("reacquires an echo starting %i samples into a reopened device frame", offset => {
  const port = {postMessage:vi.fn()} as unknown as MessagePort;
  const release = observeOutput(port);
  const before = new EchoReference(), after = new EchoReference();
  const source = sound(27000, 43);
  try {
    before.start(48000);
    playedVoice(port, source, 48000, 0);
    before.stop();
    after.start(48000);
    // The new capture clock begins in silence. Its first echo starts partway
    // through a played word, with a small fractional-device-phase error.
    const input = Float32Array.from({length: 4608}, (_, i) => {
      if (i < offset) return 0;
      const at = 19993 + i - offset;
      return .58 * source[at] + .00001 * source[at - 1];
    });
    const mic = new S16leFramer(48000, 16000, 32, frame => after.reduce(frame));
    const frames = mic.push(input).map(s16leToFloat32);
    expect(frames).toHaveLength(3);
    expect(power(frames[0].subarray(Math.ceil(offset / 3) + 9))).toBe(0);
    expect(power(frames[1])).toBe(0);
    expect(power(frames[2])).toBe(0);
  } finally {
    release();
    before.stop();
    after.stop();
  }
});

it("takes an independent chronological suffix across the loopback ring boundary", () => {
  const loop = new DigitalLoopback(16);
  const samples = Float32Array.from({length: 29}, (_, i) => i + 1);
  loop.append(samples.subarray(0, 14));
  loop.append(samples.subarray(14));
  const all = loop.recent(80);
  const part = loop.recent(14);
  loop.clear();
  expect(all).toEqual(samples.slice(-16));
  expect(part).toEqual(samples.slice(-14));
  expect(loop.recent(16)).toHaveLength(0);
});


// Vowel-like harmonics, sibilants and silence exercise alignment across
// many frames. Intentionally generate fresh input in the test process.
function spokenFrames(size: number) {
  const breath = sound(size, 19);
  return Float32Array.from(breath, (noise, i) => {
    const phase = 2 * Math.PI * (210 * i + i * i / 1300) / 16000;
    return (.25 + .75 * Math.sin(i / 984) ** 2) *
      (.27 * Math.sin(phase) + .13 * Math.sin(phase*2) + noise);
  });
}

it.each([113, 1489, 4537])("holds a reflection path across irregular worklet transfers at %i samples", lag => {
  const echo = new EchoReference();
  const playing = spokenFrames(512*45);
  const captured = new Float32Array(playing.length+lag+512);
  for (let i = 0; i < playing.length; i++) {
    captured[lag+i] += playing[i]*.32;
    captured[lag+i+47] += playing[i]*.052;
  }
  const output = new Float32Array(captured);
  let at = 0;
  for (let i = 0; i + 512 <= output.length; i+=512) {
    while (at < playing.length && at + 192 <= i+512) {
      echo.append(playing.subarray(at,at+192),16000);
      at += 192;
    }
    echo.reduce(output.subarray(i,i+512));
  }
  expect(power(output)).toBeLessThan(.01 * power(captured));
});

it("keeps a simultaneous quieter voice after a digital path settles", () => {
  const echo = new EchoReference();
  const playing = spokenFrames(512*20);
  const player = sound(playing.length,1009).map((v,i)=>i>=512*10 ? v * .52 : 0);
  const mixed = playing.map((x,i)=>x*.6+player[i]);
  for (let i=0; i<playing.length; i+=512) {
    echo.append(playing.subarray(i,i+512),16000);
    echo.reduce(mixed.subarray(i,i+512));
  }
  expect(power(mixed.map((x,i)=>x-player[i]))).toBeLessThan(power(player)*.11);
});

it("drops reference samples on a source change and on stop", () => {
  const mic = new EchoReference();
  const a = spokenFrames(512), b = sound(512,54);
  mic.append(a,16000,{} as MessagePort);
  mic.append(b,16000,{} as MessagePort);
  const copy = a.slice();
  mic.reduce(copy);
  expect(copy).toEqual(a);
  mic.stop();
  const also = b.slice();
  mic.reduce(also);
  expect(also).toEqual(b);
});


it.each([1, 2])("retains a quiet interruption at a delay of %i hardware samples past the 16 kHz grid", delta => {
  // A 48 kHz device and a 16 kHz recognizer cannot align these boundaries
  // with an integer delay. Repeated high consonants can even invert polarity.
  const echo = new EchoReference();
  const length = 45 * 512;
  const hardware = 48000;
  const lag = 4000*3 + delta;
  const at = (n: number) => {
    const t = n/hardware;
    const phrase = .3*Math.sin(2*Math.PI*382*t)+.16*Math.sin(2*Math.PI*1791*t);
    const hiss = .14*Math.sin(2*Math.PI*5820*t)+.06*Math.sin(2*Math.PI*6840*t);
    return n<0 ? 0 : (t % .32 > .21 ? hiss : phrase);
  };
  const render = Float32Array.from({length:length*3},(_,n)=>at(n));
  const input = render.map((_,n)=>.58*at(n-lag));
  const player = sound(input.length,123).map((x,i)=>i>24 * 512 * 3 && i<38*512*3 ? x*.28 : 0);
  const raw = input.map((x,i)=>x+player[i]);
  const framed = new S16leFramer(hardware);
  const baseline = new S16leFramer(hardware);
  let next = 0, first = 0, error = 0, energy = 0;
  for (let i=0; i<raw.length; i+=1536) {
    while (next+576<=i+1536) {
      echo.append(render.subarray(next,next+576),hardware);
      next += 576;
    }
    const got = s16leToFloat32(framed.push(raw.subarray(i,i+1536))[0]);
    const wanted = s16leToFloat32(baseline.push(player.subarray(i,i+1536))[0]);
    echo.reduce(got);
    if (i>=14*1536 && i<24*1536) first += power(got);
    if (i>=25*1536 && i<37*1536) {
      energy += power(wanted);
      error += power(got.map((v,k)=>v-wanted[k]));
    }
  }
  expect(first).toBeLessThan(.005);
  expect(error).toBeLessThan(energy * .4);
});

it("tracks samples across stalled UI delivery without mistaking the stall for silence", () => {
  let time = 0;
  vi.spyOn(performance, "now").mockImplementation(() => time);
  const echo = new EchoReference();
  const playing = sound(512 * 100, 75);
  let next = 0, leaked = 0;
  for (let mic = 0; mic < playing.length; mic += 512) {
    // Both worklets keep rendering while the UI occasionally blocks for 120 ms.
    time = Math.floor(mic / 6400) * 400 + Math.max(120, (mic % 6400) / 16);
    while (next + 192 <= mic + 512) {
      echo.append(playing.subarray(next, next + 192), 16000);
      next += 192;
    }
    const frame = mic < 2048 ? new Float32Array(512)
      : playing.slice(mic - 2048, mic - 2048 + 512).map(v => v * .6);
    echo.reduce(frame);
    leaked += power(frame);
  }
  expect(leaked).toBeLessThan(.001);
});

it("retains the real pause between output packets delivered in the same UI turn", () => {
  const echo = new EchoReference();
  const a = sound(256, 9), b = sound(144, 23);
  const signal = new Float32Array(512);
  signal.set(a, 0);
  signal.set(b, 368);
  echo.append(a, 16000, undefined, 2000);
  echo.append(b, 16000, undefined, 2368);
  echo.reduce(signal);
  expect(power(signal)).toBeLessThan(.0001);

  // A new timeline, even with the same port, must discard the earlier match.
  echo.append(b, 16000, undefined, 0);
  const untouched = a.slice();
  echo.reduce(untouched);
  expect(untouched).toEqual(a);
});

it.each([[48000, 1], [48000, 2], [44100, 1], [44100, 2], [96000, 3]])(
  "removes high-frequency consonants at %i Hz with a %i-sample phase shift", (rate, extra) => {
  const delay = Math.round(.064 * rate) + extra;
  const chunk = Math.round(rate * .032);
  const size = chunk * 50;
  const noise = sound(size, 81);
  const playing = Float32Array.from(noise, (v, i) => {
    const t = i / rate;
    if (t > .5 && t < .86) return 1.6 * (v - noise[i - 1]);
    return .24 * Math.sin(2 * Math.PI * 287 * t) + .13 * Math.sin(2 * Math.PI * 1244 * t);
  });
  const mic = playing.map((_, i) => i < delay ? 0 : .7 * playing[i - delay]);
  const echo = new EchoReference();
  const framer = new S16leFramer(rate);
  let sent = 0, leak = 0;
  for (let start = 0; start < size; start += chunk) {
    while (sent + 576 <= start + chunk) {
      echo.append(playing.subarray(sent, sent + 576), rate, undefined, sent);
      sent += 576;
    }
    for (const packet of framer.push(mic.subarray(start, start + chunk))) {
      const frame = s16leToFloat32(packet);
      echo.reduce(frame);
      leak += power(frame);
    }
  }
  expect(leak).toBeLessThan(.001);
});

it.each([160, -160, 81, -272])("reacquires the speaker when input timing jumps %i samples", skew => {
  const echo = new EchoReference();
  const playing = spokenFrames(512 * 40);
  const start = 512 * 12 + 193;
  const captured = playing.map((_, i) => {
    let offset = i - 1536;
    if (skew > 0 && i >= start && i < start + skew) return 0;
    if (i >= start) offset -= skew;
    return (playing[offset] ?? 0) * .7;
  });
  for (let i = 0; i < playing.length; i += 512) {
    echo.append(playing.subarray(i, i + 512), 16000, undefined, i);
    echo.reduce(captured.subarray(i, i + 512));
  }
  expect(power(captured.subarray(start + 512))).toBeLessThan(.001);
});

// A live media stream can start partway through an utterance, then pad
// a device packet with silence. Each end of the gap can fall inside a
// different 32 ms recognition frame. No physical capture or stored voice.
function withPaddedInput(first: number, gap: number, pause: number, talk = false) {
  const rate = 48000, quantum = 768;
  const lead = 21600, offset = 16832;
  const play = sound(rate * 2, 413);
  const input = new Float32Array(quantum * 60);
  const player = sound(input.length, 905);
  for (let i = 0; i < input.length; i++) {
    if (i >= first && (i < gap || i >= gap + pause))
      input[i] = .58 * play[offset + i - (i >= gap ? pause : 0)];
    player[i] *= talk && i >= gap - 240 && i < gap + pause + 1440 ? .12 : 0;
    input[i] += player[i];
  }
  const echo = new EchoReference();
  echo.start(rate);
  const mic = new S16leFramer(rate, 16000, 32, frame => echo.reduce(frame));
  const clean = new S16leFramer(rate);
  let sent = 0, leak = 0, target = 0, retained = 0;
  for (let i = 0; i < input.length; i += quantum) {
    const end = lead + i + quantum;
    echo.append(play.subarray(sent, end), rate, undefined, sent);
    sent = end;
    const [expected] = clean.push(player.subarray(i, i + quantum));
    const block = input.subarray(i, i + quantum);
    const [packet] = mic.push(block, echo.isLoopback(block));
    if (!expected) continue;
    const near = s16leToFloat32(expected), actual = s16leToFloat32(packet);
    if (!talk) leak += power(actual);
    target += power(near);
    retained += actual.reduce((sum, sample, j) => sum + sample * near[j], 0);
  }
  echo.stop();
  return {leak, retained: target ? retained / target : 0};
}

it.each([
  [1440, 16800, 480], [960, 25920, 480], [960, 9120, 480],
  [960, 1440, 480], [1440, 6720, 480], [960, 5520, 336],
  [960, 7200, 480], [960, 7200, 2016], [960, 6144, 1536],
])("removes a padded copy from %i across a gap at %i of length %i", (first, gap, pause) => {
  expect(withPaddedInput(first, gap, pause).leak).toBeLessThan(.00001);
});

it("does not gate a quiet player at the exact instant the media stream shifts", () => {
  expect(withPaddedInput(960, 25920, 480, true).retained).toBeGreaterThan(.8);
});

it("falls back on ambiguous copies and restarts the search on the next packet", () => {
  const loop = new DigitalLoopback(21600);
  const steady = new Float32Array(21600).fill(.1);
  loop.append(steady);
  const almost = steady.slice(0, 768);
  almost[766] -= .0001;
  expect(loop.matches(almost)).toBe(false);
  const voice = sound(768, 57);
  loop.append(voice);
  expect(loop.matches(voice)).toBe(true);
  loop.append(voice);
  const bad = voice.slice();
  bad[330] = NaN;
  expect(loop.matches(bad)).toBe(false);
  loop.clear();
  expect(loop.matches(voice)).toBe(false);
});

it.each([44100, 48000, 96000])("checks both sides of a padded copy before filtering at %i Hz", rate => {
  const echo = new EchoReference();
  const now = vi.spyOn(performance, "now").mockReturnValue(0);
  const a = {} as MessagePort, b = {} as MessagePort;
  const play = sound(Math.round(rate * .52), rate);
  const size = Math.round(rate * .016);
  const mix = new Float32Array(size);
  const cut = Math.round(rate * .003);
  const segment = play.slice(play.length - size, play.length - size + cut * 2).map(x => x * .58);
  mix.set(segment.subarray(0, cut));
  mix.set(segment.subarray(cut), size - cut);
  echo.start(rate);
  try {
    echo.append(play, rate, a);
    expect(echo.isLoopback(mix)).toBe(true);
    const copy = mix.slice();
    // A changed last sample or a quiet sound in the gap invalidates the entire packet.
    for (const index of [0, cut + 12, size - 1]) {
      const voice = mix.slice();
      voice[index] += .00003;
      expect(echo.isLoopback(voice)).toBe(false);
    }
    expect(mix).toEqual(copy);
    now.mockReturnValue(451);
    expect(echo.isLoopback(mix)).toBe(false);
    echo.append(play, rate, a);
    echo.append(sound(size, 1), rate, b);
    expect(echo.isLoopback(mix)).toBe(false);
    echo.append(play, rate, a);
    echo.append(sound(size, 2), rate / 2, a);
    expect(echo.isLoopback(mix)).toBe(false);
  } finally {
    echo.stop();
  }
  expect(echo.isLoopback(mix)).toBe(false);
});

it.each([8, 20, 548, 700, 1123])("locks onto a quiet leading consonant at hardware offset %i", shift => {
  const rate = 48000, delay = 4800 + shift;
  const noise = sound(rate / 2, 493);
  const playing = noise.map((x, i) => {
    const level = Math.min(1, Math.max(0, (i - 1080) / 740));
    return level * (.3 * (x - (noise[i-1] ?? 0)) + .07 * Math.sin(2 * Math.PI * 6284 * i / rate));
  });
  const mic = playing.map((_, i) => i < delay ? 0 : .7 * playing[i - delay]);
  const echo = new EchoReference();
  const framer = new S16leFramer(rate, 16000, 32, frame => echo.reduce(frame));
  let sent = 0, leak = 0;
  for (let i = 0; i + 768 <= mic.length; i += 768) {
    while (sent + 576 <= i + 768) {
      echo.append(playing.subarray(sent, sent + 576), rate, undefined, sent);
      sent += 576;
    }
    for (const packet of framer.push(mic.subarray(i, i + 768))) leak += power(s16leToFloat32(packet));
  }
  expect(leak).toBeLessThan(.00001);
});

it.each([44100, 48000, 96000])("keeps an unrelated quiet voice over an unaligned %i Hz output", rate => {
  const echo = new EchoReference();
  echo.append(sound(Math.ceil(rate * .45), 912), rate);
  const quiet = sound(512, 65).map(x => .035 * x);
  const captured = quiet.slice();
  echo.reduce(captured);
  expect(captured).toEqual(quiet);
});

it("preserves speech starting in the same frame as the first echo", () => {
  const rate = 48000;
  const play = sound(rate / 4, 415);
  const delay = 5120;
  const voice = sound(play.length, 16).map((x, i) => i >= delay ? x * .2 : 0);
  const input = voice.map((x, i) => x + .7 * (play[i - delay] ?? 0));
  const echo = new EchoReference();
  const mic = new S16leFramer(rate, 16000, 32, frame => echo.reduce(frame));
  const clean = new S16leFramer(rate);
  let kept = 0, target = 0;
  for (let start = 0; start < input.length; start += 1536) {
    echo.append(play.subarray(start, start + 1536), rate, undefined, start);
    const [expected] = clean.push(voice.subarray(start, start + 1536));
    const [packet] = mic.push(input.subarray(start, start + 1536));
    if (!expected) continue;
    const near = s16leToFloat32(expected);
    kept += s16leToFloat32(packet).reduce((sum, sample, i) => sum + sample * near[i], 0);
    target += power(near);
  }
  expect(kept / target).toBeGreaterThan(.8);
});

it.each([44100, 48000, 96000])("rechecks a lone weak match before quiet speech at %i Hz", rate => {
  const echo = new EchoReference();
  const block = Math.round(rate * .016);
  const played = sound(block * 60, 79);
  const talk = sound(block * 28, 163);
  const warm = sound(2 * block, 202);
  const lead = block * 12;
  const delay = Math.round(.128 * rate) + 1;
  const capture = new S16leFramer(rate, 16000, 32, frame => echo.reduce(frame));
  const clean = new S16leFramer(rate);
  let sent = 0, target = 0, error = 0;
  echo.start(rate);
  try {
    // Opening partway through a word gives one faint, imperfect match at
    // a different lag. Silence follows, then several clean echo frames.
    for (let n = 0; n < talk.length; n += block) {
      const end = lead + n + block;
      echo.append(played.subarray(sent, end), rate, undefined, sent);
      sent = end;
      const player = talk.subarray(n, n + block).map(x => n >= 20 * block ? .09 * x : 0);
      const input = player.map((x, i) => {
        if (n < 2 * block) return .008 * played[n + i] + .002 * warm[n + i];
        if (n < 10 * block) return 0;
        return .58 * played[lead + n + i - delay] + x;
      });
      const [expected] = clean.push(player);
      const [packet] = capture.push(input, echo.isLoopback(input));
      if (!expected || n < 20 * block) continue;
      const voice = s16leToFloat32(expected);
      target += power(voice);
      error += power(s16leToFloat32(packet).map((x, i) => x - voice[i]));
    }
  } finally {
    echo.stop();
  }
  expect(target).toBeGreaterThan(0);
  expect(error).toBeLessThan(target * .01);
});

// Compare capture with a second resampler fed only the player's voice.
// A gate that silences both signals would pass a pure echo test.
function checkQuietVoice(
  rate: number, output: Float32Array, lead: number, delay: number, player: Float32Array,
) {
  const block = Math.ceil(rate * .032);
  const echo = new EchoReference();
  const capture = new S16leFramer(rate, 16000, 32, frame => echo.reduce(frame));
  const clean = new S16leFramer(rate);
  let sent = 0, energy = 0, error = 0;
  echo.start(rate);
  try {
    for (let offset = 0; offset < player.length; offset += block) {
      const end = lead + offset + block;
      echo.append(output.subarray(sent, end), rate, undefined, sent);
      sent = end;
      const voice = player.subarray(offset, offset + block);
      const mixed = voice.map((x, i) => x + .58 * output[lead - delay + offset + i]);
      const packets = capture.push(mixed, echo.isLoopback(mixed));
      const expected = clean.push(voice);
      expect(packets).toHaveLength(expected.length);
      expected.forEach((frame, i) => {
        const target = s16leToFloat32(frame);
        const voicePower = power(target);
        if (!voicePower) return;
        energy += voicePower;
        error += power(s16leToFloat32(packets[i]).map((x, j) => x - target[j]));
      });
    }
  } finally {
    echo.stop();
  }
  expect(energy).toBeGreaterThan(0);
  expect(error / energy).toBeLessThan(.01);
}

it.each([44100, 48000, 96000])("keeps a quiet vowel near the speaker pitch at %i Hz", rate => {
  // Two nearby fundamentals beat against each other. The best correlation
  // wanders by a few hardware samples even though the echo never moved.
  const block = Math.ceil(rate * .032);
  const phase = (i: number, hz: number) => 2 * Math.PI * hz * i / rate;
  const output = Float32Array.from({length: 24 * block}, (_, i) => {
    const t = phase(i, 297);
    return .145 * Math.sin(t) + .04 * Math.sin(2 * t + .62) + .009 * Math.sin(4 * t);
  });
  const player = Float32Array.from({length: 20 * block}, (_, i) =>
    i < 10 * block ? 0 : .033 * Math.sin(phase(i + 1, 308)));
  checkQuietVoice(rate, output, 4 * block, 4 * block - 1, player);
});

it.each([[44100, 235], [48000, 312], [96000, 373], [44100, 441]])(
  "rechecks the %i Hz output clock after opening over a %i Hz vowel", (rate, pitch) => {
    // Starting halfway through a vowel can give an almost perfect match
    // one or more periods away. A pause separates it from a new syllable.
    const block = Math.ceil(rate * .032);
    const lead = Math.floor(.38 * rate);
    const delay = Math.round(.128 * rate) + 1;
    const phase = (i: number, hz: number) => 2 * Math.PI * i * hz / rate;
    const output = Float32Array.from({length: lead + 22 * block}, (_, i) => {
      const t = (i - lead + delay) / rate;
      if (t < .22) {
        const p = phase(i, pitch);
        return .19 * Math.sin(p) + .081 * Math.sin(2 * p + .63) + .009 * Math.sin(3.1 * p + .8);
      }
      if (t < .41) return 0;
      const p = phase(i, pitch + 21) + t * t * 22;
      return .21 * Math.sin(p) + .041 * Math.sin(3 * p - .7);
    });
    const player = Float32Array.from({length: 22 * block}, (_, i) =>
      i < 15 * block ? 0 : .021 * Math.sin(phase(i, 202)) + .01 * Math.sin(phase(i, 612)));
    checkQuietVoice(rate, output, lead, delay, player);
  });
