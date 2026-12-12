import { ProfileReader } from "../storage/index.ts";

const encoder = new TextEncoder();
const maxCachedRows = 2048;

export class MemoryLibrary {
  private cached?: Uint8Array | null;
  private readonly reader: ProfileReader;
  constructor(directory: string) {
    this.reader = new ProfileReader(directory);
  }

  /** No caller-selected audience. Chat and plugin tools have independent scopes. */
  ownerView() {
    if (!this.reader.available)
      return {
        status: 409,
        body: encoder.encode('{"detail":"Profile restore in progress"}'),
      };
    try {
      return this.readCommitted();
    } catch (error) {
      // The compatibility worker can wait on a busy database off the agent loop.
      if ([5, 6].includes((error as { errcode?: number }).errcode ?? -1))
        return undefined;
      throw error;
    }
  }

  private readCommitted() {
    const { db, changed } = this.reader.snapshot();
    if (changed) this.cached = undefined;
    if (this.cached === null) return undefined;
    if (!this.cached) {
      // Oversized histories stay on the streaming adapter, keeping the agent loop responsive.
      const rows = db
        .prepare(
          "SELECT id,content,created_at AS createdAt,pinned FROM visible_memories WHERE audience='owner' ORDER BY ordinal LIMIT ?",
        )
        .all(maxCachedRows + 1);
      if (rows.length > maxCachedRows) {
        this.cached = null;
        return undefined;
      }
      const memories = rows.map((row) => ({
        ...row,
        pinned: Boolean(row.pinned),
      }));
      this.cached = encoder.encode(JSON.stringify(memories));
    }
    return { status: 200, body: this.cached };
  }

  suspend() {
    this.reader.suspend();
    this.cached = undefined;
  }
  resume() {
    this.reader.resume();
  }
  close() {
    this.reader.close();
    this.cached = undefined;
  }
}
