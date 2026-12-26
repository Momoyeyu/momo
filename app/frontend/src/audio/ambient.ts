import {AmbientAssets, type Music, type Palette, type Sound} from './ambientAssets';
import {FlacTrack} from './flacTrack';
import {Effects, approach, playPreview, protectPeaks, Soundtrack} from './ambientMix';

export type {Music, Sound} from './ambientAssets';
type Config = {
  sfxVolume?: number; musicVolume?: number;
  sfxMuted?: boolean; musicMuted?: boolean;
  soundPalette?: Palette;
};

const taps = ['tap', 'tap-2', 'tap-3', 'tap-4'] as const;
const quietTime: Partial<Record<Sound, number>> = {
  tap: 65, send: 175, heart: 900, clock: 600,
  'memory-save': 900, 'memory-recall': 3500, notify: 1800,
};
const foreground = () => !document.hidden && document.hasFocus();
const level = (value: number | undefined, fallback: number) =>
  Math.min(100, Math.max(0, Number.isFinite(value) ? value! : fallback)) / 100;

function createEngine() {
  // Keep adjacent lossless segments on one sample clock. Let the platform
  // resample the continuous mix once when the physical device runs at 44.1 kHz.
  let ctx: AudioContext;
  try { ctx = new AudioContext({sampleRate: 48000}); }
  catch { ctx = new AudioContext(); }
  const music = ctx.createGain();
  const sfx = ctx.createGain();
  const background = ctx.createGain();
  background.connect(music);
  const output = protectPeaks(ctx);
  music.connect(output);
  sfx.connect(output);
  return {
    ctx, music, sfx, background,
    assets: new AmbientAssets(ctx), score: new Soundtrack(ctx, background), effects: new Effects(ctx, sfx),
  };
}

/** Environmental audio persists across routes. No inference or synthesis at runtime. */
export class AmbientAudio {
  private engine?: ReturnType<typeof createEngine>;
  private config: Config = {};
  private desired: Music = 'title';
  private customDaily: string | null = null;
  private revision = 0;
  private retryMusicAt = 0;
  private session = 0;
  private owned = false;
  private activating?: Promise<void>;
  private release?: () => void;
  private previewing?: {channel: 'sfx' | 'music'; track?: Music; stop: (immediate?: boolean) => void};
  private previewId = 0;
  private cooldown = new Map<Sound, number>();
  private lastAction = -Infinity;
  private tapIndex = 0;
  private lastGesture = -Infinity;
  private voices = new Set<object>();
  private voiceRelease?: ReturnType<typeof setTimeout>;
  private mics = new Set<object>();

  private get palette(): Palette { return this.config.soundPalette === 'glass' ? 'glass' : 'warm'; }
  private get musicLevel() { return this.config.musicMuted ? 0 : level(this.config.musicVolume, 22); }
  private get effectsLevel() { return this.config.sfxMuted ? 0 : level(this.config.sfxVolume, 35); }

  configure(config: Config) {
    const palette = this.palette;
    const previousMusic = this.musicLevel;
    const previousSfx = this.effectsLevel;
    this.config = config;
    if (!this.engine) return;
    if (this.effectsLevel && this.owned && (palette !== this.palette || !previousSfx)) void this.engine.assets.prime(this.palette);
    if (previousMusic !== this.musicLevel || previousSfx !== this.effectsLevel) this.mix();
    if (!this.effectsLevel || palette !== this.palette) {
      this.cooldown.clear();
      this.engine.effects.stop();
      if (this.previewing?.channel === 'sfx') this.previewing.stop();
    }
    if (previousMusic === this.musicLevel) return;
    if (!this.musicLevel) {
      if (this.previewing?.channel === 'music') this.previewing.stop();
      this.revision++;
      this.engine.assets.cancelMusic();
      this.engine.score.stop();
    } else void this.syncMusic();
  }

  private mix(seconds = .18) {
    if (!this.engine) return;
    const mic = this.mics.size > 0;
    const speech = !!this.voices.size || !!this.voiceRelease;
    const set = (node: GainNode, value: number) => {
      // A new GainNode defaults to unity, which would blast the very first click.
      if (!seconds) node.gain.value = value;
      else approach(node, value, seconds);
    };
    set(this.engine.sfx, mic ? 0 : this.effectsLevel * (speech ? .5 : 1));
    set(this.engine.music, mic ? 0 : this.musicLevel * (speech ? .4 : 1));
  }

  // One envelope for every overlapping utterance. RMS callbacks can arrive
  // many times per frame. Only the first onset and last release change gain.
  speech(key: object, active: boolean) {
    if (active) {
      if (this.voices.has(key)) return;
      const wasQuiet = !this.voices.size && !this.voiceRelease;
      clearTimeout(this.voiceRelease);
      this.voiceRelease = undefined;
      this.voices.add(key);
      if (wasQuiet) this.mix(.065);
    } else if (this.voices.delete(key) && !this.voices.size) {
      this.voiceRelease = setTimeout(() => {
        this.voiceRelease = undefined;
        this.mix(.65);
      }, 350);
    }
  }

  microphone(key: object, active: boolean) {
    if (active) {
      this.mics.add(key);
      this.cooldown.clear();
      this.previewing?.stop();
      this.engine?.effects.stop();
    } else this.mics.delete(key);
    this.mix(active ? .035 : .18);
  }

  scene(id: Music) {
    if (this.desired === id) return;
    this.desired = id;
    this.revision++;
    this.engine?.assets.cancelMusic(id, this.engine.score.current);
    void this.syncMusic();
  }

  dailyTrack(url: string | null) {
    if (url === this.customDaily) return;
    this.customDaily = url;
    this.engine?.assets.setDaily(url);
    // Revoke mod music even if a different scene is still loading.
    if (this.previewing?.track === 'daily') this.previewing.stop();
    this.engine?.score.stop('daily');
    if (this.desired === 'daily') {
      this.revision++;
      void this.syncMusic();
    }
  }

  private async syncMusic() {
    const engine = this.engine;
    const id = this.desired;
    if (!engine || engine.ctx.state !== 'running' || !this.owned || !this.musicLevel || engine.score.current === id) return;
    const revision = this.revision;
    this.retryMusicAt = 0;
    try {
      const clip = await engine.assets.load(id);
      // A scene change must never retire healthy music for a partial file.
      if (clip instanceof FlacTrack && engine.score.current) await clip.complete;
      if (revision !== this.revision || !this.owned || engine.ctx.state !== 'running' ||
        !this.musicLevel || engine.score.current === id) return;
      engine.score.play(id, clip);
      if (clip instanceof FlacTrack) await clip.complete;
    } catch {
      // Keep the previous loop. A later gesture may retry a transient failure.
      if (revision === this.revision) this.retryMusicAt = performance.now() + 3000;
    }
  }

  /** Resolve when audio may play, independently of how long we hold the Web Lock. */
  private async activate(ctx: AudioContext, session: number) {
    if (!this.owned && navigator.locks) {
      const acquired = await new Promise<boolean>(resolve => {
        void navigator.locks.request('momo-environment-audio', {ifAvailable: true}, lock => {
          if (!lock || session !== this.session || !foreground()) return resolve(false);
          const held = new Promise<void>(release => { this.release = release; });
          resolve(true);
          return held;
        }).catch(() => resolve(false));
      });
      if (session !== this.session) return;
      if (!acquired) {
        this.suspend();
        return;
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // A denied autoplay request may never settle in a background document.
      await Promise.race([ctx.resume(), new Promise<void>(resolve => {
        timer = setTimeout(resolve, 1200);
      })]);
      if (session !== this.session || !foreground() || ctx.state !== 'running') {
        if (session === this.session) this.suspend();
        return;
      }
      this.owned = true;
      void this.syncMusic();
    } catch {
      if (session === this.session) this.suspend();
    } finally { clearTimeout(timer); }
  }

  async unlock() {
    if (!foreground()) return;
    if (this.owned && this.engine?.ctx.state === 'running') {
      if (this.retryMusicAt && performance.now() >= this.retryMusicAt) void this.syncMusic();
      return;
    }
    if (this.activating) return this.activating;
    const session = this.session;
    try {
      if (!this.engine) {
        this.engine = createEngine();
        this.engine.assets.setDaily(this.customDaily);
        this.mix(0);
      }
      this.activating = this.activate(this.engine.ctx, session);
      if (this.effectsLevel) void this.engine.assets.prime(this.palette);
      await this.activating;
    } catch { /* Autoplay denial must never block an interaction. */ }
    finally { if (session === this.session) this.activating = undefined; }
  }

  sound(id: Sound) {
    const engine = this.engine;
    if (!engine || (!this.owned && !this.activating) || this.mics.size || !this.effectsLevel) return;
    const now = performance.now();
    if (now - (this.cooldown.get(id) ?? -Infinity) < (quietTime[id] ?? 90)) return;
    if (id === 'tap' && now - this.lastAction < 50) return;
    if (id !== 'tap') this.lastAction = now;
    this.cooldown.set(id, now);

    const session = this.session;
    const palette = this.palette;
    // During cold activation a Web Lock and the OS device can both be pending.
    // Only that first gesture gets extra grace, never a later response.
    const cold = !this.owned;
    this.lastGesture = now;
    const deadline = now + (cold ? 300 : 130);
    const cue = id === 'tap' ? taps[this.tapIndex % taps.length] : id;
    const name = `${palette}-${cue}` as const;
    const play = (buffer: AudioBuffer) => {
      if (cold && now !== this.lastGesture) return;
      if (!this.owned || session !== this.session || engine.ctx.state !== 'running' || this.palette !== palette ||
        !this.effectsLevel || this.mics.size || performance.now() > deadline ||
        this.cooldown.get(id) !== now || (id === 'tap' && this.lastAction >= now)) return;
      if (engine.effects.play(id, buffer) && id === 'tap') this.tapIndex++;
    };
    const ready = engine.assets.get(name);
    if (ready && this.owned) play(ready);
    else void Promise.all([engine.assets.load(name), this.activating]).then(([buffer]) => play(buffer)).catch(() => {});
  }

  async preview(channel: 'sfx' | 'music', signal: AbortSignal) {
    const ticket = ++this.previewId;
    this.previewing?.stop();
    await this.unlock();
    signal.throwIfAborted();
    const engine = this.engine;
    if (!engine || !this.owned || engine.ctx.state !== 'running') throw Error('Preview audio is unavailable');
    const music = channel === 'music';
    const track = this.desired;
    const palette = this.palette;
    const enabled = () => ticket === this.previewId && this.owned && !this.mics.size &&
      (music ? this.musicLevel && track === this.desired : this.effectsLevel && palette === this.palette);
    if (!enabled()) return;
    // A long mod track may exceed the cache budget. Preview the live buffer
    // rather than decoding a second copy just to play four seconds of it.
    const clip = music && (engine.score.buffer(track) ?? await engine.assets.load(track));
    const buffers = clip ? [clip instanceof FlacTrack ? await clip.preview() : clip] :
      await Promise.all([engine.assets.load(`${palette}-phone-in`), engine.assets.load(`${palette}-complete`)]);
    signal.throwIfAborted();
    if (!enabled()) return;
    await new Promise<void>(resolve => {
      const stop = playPreview(engine.ctx, buffers, music ? engine.music : engine.sfx,
        music ? engine.background : undefined, signal, () => {
          this.previewing = undefined;
          resolve();
        });
      this.previewing = {channel, track: music ? track : undefined, stop};
    });
  }

  private suspend = () => {
    this.session++;
    this.revision++;
    this.previewId++;
    this.previewing?.stop(true);
    this.engine?.effects.stop(true);
    this.cooldown.clear();
    this.lastAction = -Infinity;
    this.activating = undefined;
    this.owned = false;
    void this.engine?.ctx.suspend();
    this.release?.();
    this.release = undefined;
  };

  private visibility = () => {
    if (!foreground()) this.suspend();
    else if (this.engine) void this.unlock();
  };

  install() {
    const gesture = () => void this.unlock();
    document.addEventListener('pointerdown', gesture, true);
    document.addEventListener('keydown', gesture, true);
    document.addEventListener('visibilitychange', this.visibility);
    window.addEventListener('blur', this.suspend);
    window.addEventListener('focus', this.visibility);
    return () => {
      document.removeEventListener('pointerdown', gesture, true);
      document.removeEventListener('keydown', gesture, true);
      document.removeEventListener('visibilitychange', this.visibility);
      window.removeEventListener('blur', this.suspend);
      window.removeEventListener('focus', this.visibility);
      this.suspend();
    };
  }
}
export const ambient = new AmbientAudio();
