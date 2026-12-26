import {readFileSync} from 'node:fs';
import type {Page} from '../fixtures';

type Start = {file:string; preview:boolean};

// Observe actual decoded buffers reaching a source. A network request alone
// proves nothing when prefetch, autoplay or a late response is involved.
export async function observeAudio(page: Page) {
  // Identify the actual first encoded frame of the bundled title, also when
  // the player reads the response incrementally instead of calling arrayBuffer.
  const title = readFileSync(new URL('../../public/audio/title.flac', import.meta.url));
  let pos = 4;
  for (;;) {
    const block = title.readUInt32BE(pos);
    pos += 4 + (block & 0xffffff);
    if (block >>> 31) break;
  }
  const opening = [...title.subarray(pos, pos + 32)];
  await page.addInitScript(first => {
    const files = new WeakMap<ArrayBuffer, string>();
    const clips = new WeakMap<AudioBuffer, string>();
    const played: Start[] = [];
    Object.assign(window, {played});
    const body = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function () {
      const bytes = await body.call(this);
      if (this.url.includes('/audio/')) files.set(bytes, this.url.split('/').at(-1)!);
      return bytes;
    };
    const decode = AudioContext.prototype.decodeAudioData;
    AudioContext.prototype.decodeAudioData = async function (bytes, ...callbacks) {
      const header = new Uint8Array(bytes, 0, Math.min(74, bytes.byteLength));
      // A scheduled FLAC buffer need not have loop=true. Read its signature
      // before decodeAudioData transfers ownership of the bytes.
      const flac = header[0] === 0x66 && header[1] === 0x4c && header[2] === 0x61 && header[3] === 0x43;
      const file = files.get(bytes) ?? (flac
        ? first.every((v, i) => header[i + 42] === v) ? 'title.flac' : 'score.flac'
        : undefined);
      const clip = await decode.call(this, bytes, ...callbacks);
      if (file) clips.set(clip, file);
      return clip;
    };
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (...args) {
      start.apply(this, args);
      const file = this.buffer && clips.get(this.buffer);
      // Only the isolated music preview schedules a bounded excerpt.
      if (file && this.context.state === 'running') played.push({file, preview: args[2] !== undefined});
    };
  }, opening);
  return () => page.evaluate(() => (window as unknown as {played: Start[]}).played);
}
