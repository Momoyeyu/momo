/** The game ships 48 kHz stereo loops with seek points at complete frame
 * boundaries. The album, arbitrary mod audio and other formats never go here.
 * RFC 9639 §§8.2, 8.5. A decoder without this support can play the original. */
const rate = 48000;
const headerSize = 42;

type Point = {sample: number; byte: number};

function seekPoints(file: ArrayBuffer, size = file.byteLength): Point[] | undefined {
  if (!Number.isSafeInteger(size) || size < headerSize || size > file.byteLength || file.byteLength > 32 * 1024 * 1024) return;
  const view = new DataView(file, 0, size);
  if (view.getUint32(0) !== 0x664c6143 || view.getUint32(4) !== 34 ||
      view.getUint32(18) !== 0x0bb802f0) return;
  const frames = view.getUint32(22);
  let cursor = headerSize;
  const points: Point[] = [];
  for (;;) {
    if (cursor + 4 > Math.min(65536, view.byteLength)) return;
    const block = view.getUint8(cursor);
    const size = view.getUint32(cursor) & 0xffffff;
    cursor += 4;
    const end = cursor + size;
    if (end > view.byteLength) return;
    if ((block & 127) === 3) {
      if (points.length || size % 18 || size > 256 * 18) return;
      for (let pos = cursor; pos < end; pos += 18) {
        // No placeholders or high 32 bits in a built-in score.
        if (view.getUint32(pos) || view.getUint32(pos + 8)) return;
        points.push({sample: view.getUint32(pos + 4), byte: view.getUint32(pos + 12)});
      }
    }
    cursor = end;
    if (block & 128) break;
  }
  if (points.length < 3 || points[0].byte || points[0].sample) return;
  for (const point of points) point.byte += cursor;
  points.push({sample: frames, byte: file.byteLength});
  for (let i = 0; i < points.length - 1; i++) {
    const length = points[i + 1].sample - points[i].sample;
    const at = points[i].byte;
    if (length < .4 * rate || length > 5 * rate || at + 2 >= points[i + 1].byte ||
        points[i + 1].byte > file.byteLength) return;
    if (at + 2 <= size && (view.getUint16(at) & 0xfffe) !== 0xfff8) return;
  }
  return points;
}

export class FlacTrack {
  readonly count: number;
  readonly bytes: number;

  private constructor(
    private readonly ctx: BaseAudioContext,
    private readonly data: ArrayBuffer,
    private readonly points: Point[],
    readonly first: AudioBuffer,
    readonly complete: Promise<void> = Promise.resolve(),
  ) {
    this.count = points.length - 1;
    this.bytes = data.byteLength + first.length * 8;
  }

  static async open(ctx: BaseAudioContext, file: ArrayBuffer, size = file.byteLength, complete?: Promise<void>) {
    if (ctx.sampleRate !== rate) return;
    const points = seekPoints(file, size);
    if (!points || points[1].byte > size) return;
    try {
      const first = await decode(ctx, file, points[0], points[1]);
      return new FlacTrack(ctx, file, points, first, complete);
    } catch {
      // Some decoders require the original stream. It has not been detached.
      return undefined;
    }
  }

  async part(index: number) {
    if (index === 0) return this.first;
    await this.complete;
    return decode(this.ctx, this.data, this.points[index], this.points[index + 1]);
  }

  async preview() {
    await this.complete;
    const end = this.points.find(point => point.sample >= rate * 4) ?? this.points[this.count];
    return decode(this.ctx, this.data, this.points[0], end);
  }

  /** Recover at the current musical position if a later frame cannot be decoded alone. */
  async remainder(index: number) {
    await this.complete;
    const clip = await this.ctx.decodeAudioData(this.data.slice(0));
    return {clip, offset: this.points[index].sample / rate};
  }
}

export type MusicClip = AudioBuffer | FlacTrack;

async function decode(ctx: BaseAudioContext, file: ArrayBuffer, from: Point, to: Point) {
  const count = to.sample - from.sample;
  const slice = new Uint8Array(headerSize + to.byte - from.byte);
  slice.set(new Uint8Array(file, 0, headerSize));
  slice[4] = 0x80; // Only STREAMINFO, without the original file's seek table.
  new DataView(slice.buffer).setUint32(22, count);
  slice.fill(0, 26, 42); // The whole-stream MD5 does not describe this excerpt.
  slice.set(new Uint8Array(file, from.byte, to.byte - from.byte), headerSize);
  const pcm = await ctx.decodeAudioData(slice.buffer);
  if (pcm.length !== count || pcm.numberOfChannels !== 2 || pcm.sampleRate !== rate)
    throw Error('Incomplete music segment');
  return pcm;
}

/** Consume packaged files once. The first 64 KiB contains the index and the
 * entire pickup. Network transfers without a bounded length keep the reliable
 * whole-file path. A partial download must never become a cached score. */
export async function readMusic(ctx: BaseAudioContext, response: Response, signal: AbortSignal) {
  const length = Number(response.headers?.get('content-length'));
  // Fast-start is only for the installed game and local development. Do not
  // assume a remote web download can finish inside the first half-second.
  const local = /^(?:momo:\/\/app\/|tauri:\/\/localhost\/|https?:\/\/(?:tauri\.localhost|localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/)/.test(response.url);
  if (!local || !response.body || ctx.sampleRate !== rate || !Number.isSafeInteger(length) ||
      length < 65536 || length > 32 * 1024 * 1024 || response.headers.has('content-encoding')) {
    const bytes = await response.arrayBuffer();
    signal.throwIfAborted();
    return await FlacTrack.open(ctx, bytes) ?? bytes;
  }
  const bytes = new Uint8Array(length);
  const reader = response.body.getReader();
  let used = 0;
  const read = async (target: number) => {
    while (used < target) {
      const {value, done} = await reader.read();
      signal.throwIfAborted();
      if (done || value.byteLength > length - used) throw Error('Truncated soundtrack');
      bytes.set(value, used);
      used += value.byteLength;
    }
  };
  const first = read(65536);
  const complete = first.then(async () => {
    await read(length);
    if (!(await reader.read()).done) throw Error('Unexpected trailing audio data');
  }).finally(() => reader.releaseLock());
  // Attach an observer before decoding the pickup. Its consumer still sees
  // the error and a rejected stream is never admitted to the reusable cache.
  void complete.catch(() => {});
  await first;
  const pickup = await FlacTrack.open(ctx, bytes.buffer, used, complete);
  signal.throwIfAborted();
  if (pickup) return pickup;
  await complete;
  return bytes.buffer;
}
