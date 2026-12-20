import {tempo, type Music, type Sound} from './ambientAssets';

function hold(gain: AudioParam, now: number) {
  // A constant plateau has no automation event at "now". Anchor it explicitly
  // or a new linear ramp can start at the previous event and jump on abort.
  const value = gain.value;
  if (gain.cancelAndHoldAtTime) gain.cancelAndHoldAtTime(now);
  else gain.cancelScheduledValues(now);
  gain.setValueAtTime(value, now);
}

/** Keep the normal mix linear. A soft knee above −3 dBFS catches coincident
 * peaks when both sliders are at maximum, without any compressor lookahead. */
export function protectPeaks(ctx: AudioContext) {
  const output = ctx.createWaveShaper();
  const curve = new Float32Array(2049);
  for (let i = 0; i < curve.length; i++) {
    const x = i / 1024 - 1;
    const excess = Math.max(0, Math.abs(x) - .7);
    curve[i] = x - Math.sign(x) * excess * excess / .6;
  }
  output.curve = curve;
  output.connect(ctx.destination);
  return output;
}

/** Duration here is the time to reach ~95% of the new level. */
export function approach(node: GainNode, target: number, seconds = .18) {
  const now = node.context.currentTime;
  hold(node.gain, now);
  node.gain.setTargetAtTime(target, now, seconds / 3);
}

const silence = .024;
function fadeOut(gain: GainNode, now: number) {
  hold(gain.gain, now);
  gain.gain.linearRampToValueAtTime(0, now + silence);
  return now + silence;
}

// Preserve the accent for a confirmed action even if a previous screen's
// longer decorative tails still fill all four voices.
const priorities: Partial<Record<Sound, number>> = {
  tap: 0, send: 2, heart: 2, clock: 2, 'memory-save': 2, 'memory-recall': 2,
};
type Effect = {source: AudioBufferSourceNode; gain: GainNode; priority: number};

export class Effects {
  private playing = new Set<Effect>();

  constructor(private ctx: AudioContext, private output: GainNode) {}

  play(id: Sound, clip: AudioBuffer) {
    const priority = priorities[id] ?? 1;
    if (this.playing.size >= 4) {
      const oldest = [...this.playing].sort((a, b) => a.priority - b.priority)[0];
      if (priority < oldest.priority) return false;
      this.retire(oldest);
    }
    const source = this.ctx.createBufferSource();
    const gain = this.ctx.createGain();
    source.buffer = clip;
    source.connect(gain);
    gain.connect(this.output);
    const voice = {source, gain, priority};
    source.onended = () => {
      this.playing.delete(voice);
      source.disconnect();
      gain.disconnect();
    };
    source.start();
    this.playing.add(voice);
    return true;
  }

  private retire(voice: Effect) {
    voice.source.stop(fadeOut(voice.gain, this.ctx.currentTime));
    this.playing.delete(voice);
  }

  stop(immediate = false) {
    for (const voice of this.playing) {
      if (immediate) voice.gain.disconnect();
      this.retire(voice);
    }
  }
}

type Loop = {id: Music; source: AudioBufferSourceNode; gain: GainNode; started: number};

// Piecewise sine/cosine avoids a loudness trough halfway between unrelated cues.
// Keep every piece interruptible, including when the player changes scene twice.
function fade(gain: AudioParam, start: number, seconds: number, incoming: boolean) {
  const initial = incoming ? 0 : gain.value;
  gain.setValueAtTime(initial, start);
  for (let i = 1; i <= 12; i++) {
    const angle = i * Math.PI / 24;
    const value = incoming ? Math.sin(angle) : i === 12 ? 0 : initial * Math.cos(angle);
    gain.linearRampToValueAtTime(value, start + seconds * i / 12);
  }
}

export class Soundtrack {
  private loops = new Set<Loop>();
  private foreground?: Loop;

  constructor(private ctx: AudioContext, private output: GainNode) {}

  get current() { return this.foreground?.id; }
  buffer(id: Music) { return this.current === id ? this.foreground?.source.buffer : undefined; }

  play(id: Music, clip: AudioBuffer) {
    const now = this.ctx.currentTime;
    const previous = this.foreground;
    // Title and connection share a pulse. Never wait more than a third of a
    // second or quantize mod music, whose tempo we don't know.
    let started = now;
    if (previous && previous.started <= now && tempo[previous.id] === tempo[id] && id !== 'daily') {
      const beat = 60 / tempo[id];
      const wait = (beat - (now - previous.started) % beat) % beat;
      if (wait <= .33) started += wait;
    }
    const source = this.ctx.createBufferSource();
    source.buffer = clip;
    source.loop = true;
    source.loopEnd = clip.duration;
    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    source.connect(gain);
    gain.connect(this.output);
    const loop = {id, source, gain, started};
    source.onended = () => {
      this.loops.delete(loop);
      source.disconnect();
      gain.disconnect();
    };
    const duration = previous ? 1.2 : .45;
    fade(gain.gain, started, duration, true);
    source.start(started);
    // Retain at most two fading stems under the new one, even when a user
    // races through the entire music list on a high sample rate device.
    const oldLoops = [...this.loops].sort((a, b) => b.gain.gain.value - a.gain.gain.value);
    for (const [index, old] of oldLoops.entries()) {
      if (index >= 2 || old.started > now || (old !== previous && old.gain.gain.value < .05)) {
        this.retire(old);
      } else {
        // A quick third selection can arrive while the oldest loop is still
        // carrying most of the music. Fade that tail too, never hard-cut it.
        hold(old.gain.gain, now);
        fade(old.gain.gain, started, duration, false);
        old.source.stop(started + duration + .01);
      }
    }
    this.foreground = loop;
    this.loops.add(loop);
  }

  private retire(loop: Loop) {
    const now = this.ctx.currentTime;
    loop.source.stop(loop.started > now ? now : fadeOut(loop.gain, now));
    this.loops.delete(loop);
    if (this.foreground === loop) this.foreground = undefined;
  }

  stop(id?: Music) {
    for (const loop of this.loops) if (!id || loop.id === id) this.retire(loop);
  }
}

/** One sonic example per settings action. Music borrows the background bus;
 * include the tail of each short effect and fade an interrupted preview. */
export function playPreview(
  ctx: AudioContext, buffers: AudioBuffer[], output: GainNode, background: GainNode | undefined,
  signal: AbortSignal, done: () => void,
) {
  let at = ctx.currentTime;
  const gain = ctx.createGain();
  gain.connect(output);
  const sources = buffers.map(buffer => {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);
    return source;
  });
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    signal.removeEventListener('abort', cancel);
    if (background) approach(background, 1);
    done();
  };
  const stop = (immediate = false) => {
    if (immediate) gain.disconnect();
    const until = fadeOut(gain, ctx.currentTime);
    for (const source of sources) source.stop(until);
    finish();
  };
  const cancel = () => stop();
  signal.addEventListener('abort', cancel, {once: true});
  sources.at(-1)!.onended = () => {
    sources.forEach(source => source.disconnect());
    gain.disconnect();
    finish();
  };
  if (background) {
    hold(background.gain, at);
    at += .06;
    background.gain.linearRampToValueAtTime(0, at);
    const duration = Math.min(buffers[0].duration, 4);
    const end = at + duration;
    const tail = Math.min(.16, duration * .4);
    gain.gain.setValueAtTime(0, at);
    gain.gain.linearRampToValueAtTime(1, at + Math.min(.012, tail));
    gain.gain.setValueAtTime(1, end - tail);
    gain.gain.linearRampToValueAtTime(0, end);
    background.gain.setTargetAtTime(1, end - tail * .66, .06);
    sources[0].start(at, 0, duration);
  } else {
    sources.forEach((source, index) => {
      source.start(at);
      at += buffers[index].duration + .16;
    });
  }
  return stop;
}
