import {expect, it, vi} from 'vitest';
import {FlacTrack, readMusic} from './flacTrack';

const sample = () => {
  const cursor = 138, buf = new ArrayBuffer(cursor + 3000), view = new DataView(buf);
  view.setUint32(0, 0x664c6143); view.setUint32(4, 34);
  view.setUint32(18, 0x0bb802f0); view.setUint32(22, 144000);
  view.setUint32(42, 0x04000022); view.setUint32(80, 0x83000036); // Comment and final seek table (3 points)
  [[0, 0], [48000, 1000], [96000, 2000]].forEach(([s, b], i) => {
    view.setUint32(88 + i * 18, s); view.setUint32(96 + i * 18, b);
  });
  for (const at of [138, 1138, 2138]) view.setUint16(at, 0xfff8);
  const pcm = {length: 48000, numberOfChannels: 2, sampleRate: 48000} as AudioBuffer;
  const decode = vi.fn(async () => pcm);
  const ctx = {sampleRate: 48000, decodeAudioData: decode} as unknown as BaseAudioContext;
  return {buf, view, decode, ctx, pcm};
};

it('accepts a well-formed in-memory sample as control', async () => {
  const {buf, decode, ctx} = sample();
  expect(await FlacTrack.open(ctx, buf)).toBeInstanceOf(FlacTrack);
  expect(decode).toHaveBeenCalledTimes(1);
});

it('rejects missing index and mismatched formats before decoding', async () => {
  const noIndex = sample(), badMagic = sample(), badRate = sample();
  noIndex.view.setUint8(80, 0x81); // metadata block is not a seektable
  badMagic.view.setUint32(0, 0x664c6144);
  expect(await FlacTrack.open(noIndex.ctx, noIndex.buf)).toBeUndefined();
  expect(await FlacTrack.open(badMagic.ctx, badMagic.buf)).toBeUndefined();
  expect(await FlacTrack.open(Object.assign(badRate.ctx, {sampleRate: 44100}), badRate.buf)).toBeUndefined();
  for (const s of [noIndex, badMagic, badRate]) expect(s.decode).not.toHaveBeenCalled();
});

it('rejects malicious out-of-bounds tables and offsets without decoding', async () => {
  const bigBlock = sample(), bigOffset = sample(), partial = sample();
  bigBlock.view.setUint32(80, 0x83ffffff); // declared block runs past buffer
  bigOffset.view.setUint32(114, 0x7fffffff); // frame byte offset beyond EOF
  expect(await FlacTrack.open(bigBlock.ctx, bigBlock.buf)).toBeUndefined();
  expect(await FlacTrack.open(bigOffset.ctx, bigOffset.buf)).toBeUndefined();
  expect(await FlacTrack.open(partial.ctx, partial.buf, 500)).toBeUndefined();
  for (const s of [bigBlock, bigOffset, partial]) expect(s.decode).not.toHaveBeenCalled();
});

it('rejects duplicate seektables and forged frame sync words before decoding', async () => {
  const dup = sample(), fakeSync = sample();
  dup.view.setUint32(80, 0x03000036); // first seektable is not the last block
  dup.view.setUint32(138, 0x83000036); // second seektable starts immediately after it
  fakeSync.view.setUint16(1138, 0x0000);
  expect(await FlacTrack.open(dup.ctx, dup.buf)).toBeUndefined();
  expect(await FlacTrack.open(fakeSync.ctx, fakeSync.buf)).toBeUndefined();
  expect(dup.decode).not.toHaveBeenCalled();
  expect(fakeSync.decode).not.toHaveBeenCalled();
});

it('rejects decoded segments whose length, channels or rate do not match', async () => {
  const {buf, decode, ctx, pcm} = sample();
  decode.mockResolvedValueOnce({...pcm, length: 47999} as AudioBuffer);
  decode.mockResolvedValueOnce({...pcm, numberOfChannels: 1} as AudioBuffer);
  decode.mockResolvedValueOnce({...pcm, sampleRate: 44100} as AudioBuffer);
  for (let i = 0; i < 3; i++) expect(await FlacTrack.open(ctx, buf)).toBeUndefined();
  expect(decode).toHaveBeenCalledTimes(3);
});

function streamed() {
  const {buf, ctx, pcm} = sample();
  const prefix = new Uint8Array(65536);
  prefix.set(new Uint8Array(buf));
  let input!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({start(controller) {
    input = controller;
    controller.enqueue(prefix);
  }}), {headers: {'content-length': '65537'}});
  Object.defineProperty(response, 'url', {value: 'momo://app/audio/title.flac'});
  return {input, ctx, pcm, response};
}

it('makes a local pickup playable before EOF but does not read absent bytes', async () => {
  const {ctx, input, response, pcm} = streamed();
  const track = await readMusic(ctx, response, new AbortController().signal);
  if (!(track instanceof FlacTrack)) throw Error('No pickup');
  expect(track.first).toBe(pcm);
  const next = track.part(1);
  expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
  input.enqueue(new Uint8Array(1));
  input.close();
  expect(await next).toBe(pcm);
  expect(response.body!.locked).toBe(false);
});

it('rejects a truncated download and never decodes unfilled frames', async () => {
  const {ctx, input, response} = streamed();
  const track = await readMusic(ctx, response, new AbortController().signal);
  if (!(track instanceof FlacTrack)) throw Error('No pickup');
  input.close();
  await expect(track.part(1)).rejects.toThrow('Truncated');
  expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
  expect(response.body!.locked).toBe(false);
});
