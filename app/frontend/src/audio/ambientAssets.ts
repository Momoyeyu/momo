import {readModAsset} from '../services/resourceClient';

export type Sound =
  | 'tap' | 'confirm' | 'cancel' | 'on' | 'off' | 'phone-in' | 'phone-out'
  | 'boot' | 'home' | 'complete' | 'notify'
  | 'memory-save' | 'memory-recall' | 'heart' | 'clock' | 'send';
export type Palette = 'warm' | 'glass';
export const tempo = {title: 76, connection: 76, daily: 84, night: 64, uplift: 96, comfort: 68, morning: 88, evening: 72};
export type Music = keyof typeof tempo;
type Cue = Sound | 'tap-2' | 'tap-3' | 'tap-4';
type Asset = Music | `${Palette}-${Cue}`;

// The title's three first gestures go ahead of tap variations in the fetch queue.
const frequent: Cue[] = ['heart', 'boot', 'confirm', 'tap', 'cancel', 'tap-2', 'tap-3', 'tap-4'];
const musicBudget = 80 * 1024 * 1024;
const isMusic = (id: Asset): id is Music => id in tempo;
const bytes = (clip: AudioBuffer) => clip.length * clip.numberOfChannels * Float32Array.BYTES_PER_ELEMENT;

/** One decoded palette plus at most two scores. Long mod tracks can play without
 * also occupying a cache slot. In-flight requests are shared with previews. */
export class AmbientAssets {
  private cache = new Map<Asset, AudioBuffer>();
  private pending = new Map<Asset, {request: AbortController; result: Promise<AudioBuffer>}>();
  private musicDecode?: Promise<void>;
  private primed?: Palette;
  private daily: string | null = null;

  constructor(private ctx: AudioContext) {}

  prime(palette: Palette) {
    if (palette === this.primed) return;
    this.primed = palette;
    for (const id of this.cache.keys()) {
      if (!isMusic(id) && !id.startsWith(palette + '-')) this.cache.delete(id);
    }
    for (const [id, {request}] of this.pending) {
      if (!isMusic(id) && !id.startsWith(palette + '-')) request.abort();
    }
    for (const id of frequent) void this.load(`${palette}-${id}`).catch(() => {});
  }

  setDaily(url: string | null) {
    this.daily = url;
    this.pending.get('daily')?.request.abort();
    this.cache.delete('daily');
  }

  cancelMusic(except?: Music) {
    for (const [id, {request}] of this.pending) {
      if (isMusic(id) && id !== except) request.abort();
    }
  }

  private remember(id: Asset, clip: AudioBuffer) {
    if (isMusic(id)) {
      if (bytes(clip) > musicBudget) return;
      const scores = [...this.cache.keys()].filter(isMusic);
      let size = bytes(clip);
      // Keep the most recently used track if both fit.
      for (const [index, key] of scores.reverse().entries()) {
        size += bytes(this.cache.get(key)!);
        if (index || size > musicBudget) this.cache.delete(key);
      }
    }
    this.cache.set(id, clip);
  }

  private async decode(url: string, request: AbortController, kind: 'mod' | 'music' | 'effect') {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15000)]);
    const response = await (kind === 'mod' ? readModAsset(url, signal) : fetch(url, {signal}));
    if (!response.ok) throw Error('Audio unavailable');
    signal.throwIfAborted();
    const data = await response.arrayBuffer();
    // decodeAudioData cannot be aborted. Keep large decodes single-file while
    // short UI cues still decode immediately on a separate path.
    const music = kind !== 'effect';
    if (music && this.musicDecode) await this.musicDecode;
    signal.throwIfAborted();
    const decoded = this.ctx.decodeAudioData(data);
    if (music) this.musicDecode = decoded.then(() => {}, () => {});
    const clip = await decoded;
    signal.throwIfAborted();
    return clip;
  }

  private async fetchClip(id: Asset, request: AbortController) {
    if (id === 'daily' && this.daily) {
      try { return await this.decode(this.daily, request, 'mod'); }
      catch { request.signal.throwIfAborted(); }
    }
    return isMusic(id) ? this.decode('/audio/' + id + '.flac', request, 'music')
      : this.decode('/audio/' + id + '.wav', request, 'effect');
  }

  get(id: Asset) { return this.cache.get(id); }

  load(id: Asset): Promise<AudioBuffer> {
    const ready = this.cache.get(id);
    if (ready) {
      if (isMusic(id)) {
        this.cache.delete(id);
        this.cache.set(id, ready);
      }
      return Promise.resolve(ready);
    }
    const job = this.pending.get(id);
    if (job && !job.request.signal.aborted) return job.result;
    const request = new AbortController();
    const result = this.fetchClip(id, request).then(clip => {
      request.signal.throwIfAborted();
      this.remember(id, clip);
      return clip;
    }).finally(() => {
      if (this.pending.get(id)?.request === request) this.pending.delete(id);
    });
    this.pending.set(id, {request, result});
    return result;
  }
}
