import {describe, expect, it, vi} from 'vitest';
import {ScoreVoice} from './scoreVoice';
import {FlacTrack} from './flacTrack';

type Source = {
  buffer: AudioBuffer | null; loop: boolean; loopEnd: number; onended: (() => void) | null;
  connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>;
};
const flush = async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); };
const deferred = () => {
  let resolve!: (clip: AudioBuffer) => void, reject!: (error: Error) => void;
  const promise = new Promise<AudioBuffer>((r, j) => { resolve = r; reject = j; });
  return {promise, resolve, reject};
};

function setup(part: (index: number) => Promise<AudioBuffer>, whole = false) {
  const sources: Source[] = [];
  const clip = {length: 48000, duration: 1} as AudioBuffer;
  const remainder = vi.fn();
  const track = Object.assign(Object.create(FlacTrack.prototype), {
    first: clip, count: 2, part, remainder,
  }) as FlacTrack;
  const ctx = {
    currentTime: 0, sampleRate: 48000,
    createBufferSource: () => {
      const source: Source = {buffer: null, loop: false, loopEnd: 0, onended: null,
        connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn()};
      sources.push(source);
      return source;
    },
  };
  const ended = vi.fn();
  const voice = new ScoreVoice(ctx as unknown as BaseAudioContext, {} as GainNode, whole ? clip : track, ended);
  return {voice, ctx, sources, ended, clip, remainder};
}

describe('ScoreVoice.stop', () => {
  it('stops scheduled audio and invokes cleanup once when onended fires', () => {
    const h = setup(() => new Promise(() => {}));
    h.voice.start(0);
    h.voice.stop(.5);
    expect(h.sources).toHaveLength(1);
    expect(h.sources[0].stop).toHaveBeenLastCalledWith(.5);
    h.sources[0].onended?.();
    expect(h.sources[0].disconnect).toHaveBeenCalledTimes(1);
    expect(h.ended).toHaveBeenCalledTimes(1);
  });

  it('keeps the earlier deadline when rapid stop follows crossfade stop', async () => {
    const pending = new Promise<AudioBuffer>(() => {});
    const extra = {length: 48000, duration: 1} as AudioBuffer;
    const h = setup(index => index === 1 ? Promise.resolve(extra) : pending);
    h.voice.start(0);
    await flush();
    expect(h.sources).toHaveLength(2);
    h.ctx.currentTime = .4;
    h.voice.stop(3);
    h.voice.stop(.5);
    for (const source of h.sources) {
      expect(source.stop).toHaveBeenNthCalledWith(1, 3);
      expect(source.stop).toHaveBeenLastCalledWith(.5);
    }
    for (const source of h.sources) source.onended?.();
    expect(h.ended).toHaveBeenCalledTimes(1);
  });

  it('ignores a pending part rejection after stop without leaking or calling back twice', async () => {
    const d = deferred();
    const h = setup(() => d.promise);
    h.voice.start(0);
    h.voice.stop(.5);
    h.sources[0].onended?.();
    expect(h.ended).toHaveBeenCalledTimes(1);
    d.reject(Error('decode failed'));
    await flush();
    expect(h.sources).toHaveLength(1);
    expect(h.remainder).not.toHaveBeenCalled();
    expect(h.ended).toHaveBeenCalledTimes(1);
  });
});

it('disconnects a whole-file loop after a timed stop', () => {
  const h = setup(async () => { throw Error('unexpected part'); }, true);
  h.voice.start(0);
  expect(h.sources[0].loop).toBe(true);
  h.voice.stop(.3);
  h.ctx.currentTime = .3;
  h.sources[0].onended?.();
  h.voice.stop(1);
  expect(h.ended).toHaveBeenCalledOnce();
  expect(h.sources[0].disconnect).toHaveBeenCalledOnce();
});

it('schedules a successor before the final long segment ends, even across wraparound', async () => {
  const longer = {length: 180000, duration: 3.75} as AudioBuffer;
  const h = setup(async i => i === 1 ? longer : h.clip);
  h.voice.start(.125);
  await flush();
  expect(h.sources).toHaveLength(2);
  h.ctx.currentTime = 1.125;
  h.sources[0].onended?.();
  await flush();
  expect(h.sources[2].start).toHaveBeenCalledWith(4.875);
  h.voice.stop(1.2);
  h.sources.slice(1).forEach(s => s.onended?.());
  expect(h.ended).toHaveBeenCalledOnce();
});

it('continues where a platform refused to decode the middle of a FLAC', async () => {
  const h = setup(async () => { throw Error('no partial audio'); });
  h.remainder.mockResolvedValue({clip: h.clip, offset: 1});
  h.voice.start(0);
  await flush();
  expect(h.remainder).toHaveBeenCalledExactlyOnceWith(1);
  expect(h.sources[1].start).toHaveBeenCalledWith(1, 1);
  expect(h.sources[1].loop).toBe(true);
  h.sources[0].onended?.();
  h.voice.stop(1.3);
  h.sources[1].onended?.();
  expect(h.ended).toHaveBeenCalledOnce();
});
