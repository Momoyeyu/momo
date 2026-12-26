import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {readFileSync} from "node:fs";
import {AmbientAssets, tempo} from './ambientAssets';

const clip = (mb: number) => ({length: mb * 1024 * 1024 / 8, numberOfChannels: 2} as AudioBuffer);
const decode = vi.fn(async () => clip(16));
const create = () => new AmbientAssets({decodeAudioData: decode} as unknown as AudioContext);

beforeEach(() => {
  decode.mockReset();
  vi.stubGlobal('fetch', vi.fn(async () => ({ok: true, arrayBuffer: async () => new ArrayBuffer(2)})));
});
afterEach(() => vi.unstubAllGlobals());

it('retains the last two used scores, never more than 80 MiB or an oversized mod', async () => {
  const bank = create();
  const first = await bank.load('title');
  await bank.load('night');
  await bank.load('title');
  await bank.load('comfort');
  expect(bank.get('night')).toBeUndefined();
  expect(bank.get('title')).toBe(first);
  decode.mockResolvedValueOnce(clip(72));
  await bank.load('uplift');
  expect(bank.get('comfort')).toBeUndefined();
  expect(bank.get('title')).toBeUndefined();
  expect(bank.get('uplift')).toBeDefined();
  decode.mockResolvedValueOnce(clip(120));
  bank.setDaily('/api/mods/demo/assets/long.flac');
  expect(await bank.load('daily')).toEqual(clip(120));
  expect(bank.get('daily')).toBeUndefined();
});

it('finishes an obsolete decode before expanding the next score, without blocking short cues', async () => {
  const bank = create();
  let finish!: (buffer: AudioBuffer) => void;
  decode.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const title = bank.load('title');
  expect(bank.load('title')).toBe(title);
  await new Promise(resolve => setTimeout(resolve, 0));
  bank.cancelMusic('night');
  const night = bank.load('night');
  const cue = await bank.load('warm-send');
  expect(cue).toBeDefined();
  expect(decode).toHaveBeenCalledTimes(2);
  finish(clip(25));
  await expect(title).rejects.toThrow();
  expect(await night).toBeDefined();
  expect(decode).toHaveBeenCalledTimes(3);
  expect(bank.get('title')).toBeUndefined();
});

it('warms the current palette just once and drops its retired clips on switch', async () => {
  const bank = create();
  await bank.prime('warm');
  await bank.load('warm-tap');
  const count = decode.mock.calls.length;
  expect(count).toBe(19);
  for (const cue of ['send', 'memory-save', 'memory-recall', 'clock'] as const) {
    expect(bank.get(`warm-${cue}`)).toBeDefined();
  }
  await bank.prime('warm');
  await bank.load('warm-tap');
  expect(decode).toHaveBeenCalledTimes(count);
  await bank.prime('glass');
  await bank.load('glass-tap');
  expect(bank.get('warm-tap')).toBeUndefined();
  expect(bank.get('glass-tap-4')).toBeDefined();
});

it('publishes one ordered set of tempo, titles and recording durations', () => {
  const data = JSON.parse(readFileSync(new URL('../../public/audio/manifest.json', import.meta.url), 'utf8'));
  expect(Object.keys(tempo)).toEqual(Object.keys(data.music));
  expect(data.album.map((track: {id: string}) => track.id)).toEqual(Object.keys(tempo));
  for (const [id, bpm] of Object.entries(tempo)) {
    const clip = data.music[id];
    expect(clip.bpm).toBe(bpm);
    expect(clip.frames).toBe(Math.round(clip.bars * clip.beatsPerBar * 60 * clip.sampleRate / bpm));
  }
});
