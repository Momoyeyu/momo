/** Binary framing keeps screenshots, archives and PCM out of JSON/base64. */
import type { Writable } from "node:stream";

const MAX_HEADER = 64 * 1024 * 1024;
export const CHUNK_SIZE = 256 * 1024;

export function sendFrame(
  output: Writable,
  message: object,
  body?: Uint8Array,
) {
  const header = Buffer.from(JSON.stringify(message));
  const size = body?.byteLength ?? 0;
  if (!header.length || header.length > MAX_HEADER || size > CHUNK_SIZE)
    throw Error("Invalid frame size");
  const prefix = Buffer.allocUnsafe(8);
  prefix.writeUInt32BE(header.length);
  prefix.writeUInt32BE(size, 4);
  output.cork();
  try {
    output.write(prefix);
    output.write(header);
    if (size) output.write(body);
  } finally {
    output.uncork();
  }
}

/** Incremental decode. Large model results can arrive split across thousands of reads. */
export class FrameDecoder {
  private readonly prefix = Buffer.alloc(8);
  private target = this.prefix;
  private offset = 0;
  private headerLength = 0;

  private readonly deliver: (header: unknown, body: Uint8Array) => void;

  constructor(deliver: (header: unknown, body: Uint8Array) => void) {
    this.deliver = deliver;
  }

  push(block: Buffer) {
    let start = 0;
    while (start < block.length) {
      const count = block.copy(this.target, this.offset, start);
      start += count;
      this.offset += count;
      if (this.offset < this.target.length) continue;
      this.offset = 0;
      if (this.target === this.prefix) {
        this.headerLength = this.prefix.readUInt32BE();
        const size = this.prefix.readUInt32BE(4);
        if (
          !this.headerLength ||
          this.headerLength > MAX_HEADER ||
          size > CHUNK_SIZE
        )
          throw Error("Invalid worker frame size");
        this.target = Buffer.allocUnsafe(this.headerLength + size);
      } else {
        const frame = this.target;
        this.target = this.prefix;
        const header: unknown = JSON.parse(
          frame.toString("utf8", 0, this.headerLength),
        );
        // Give the port only the body, never the backing buffer with other envelopes.
        this.deliver(header, new Uint8Array(frame.subarray(this.headerLength)));
      }
    }
  }
}
