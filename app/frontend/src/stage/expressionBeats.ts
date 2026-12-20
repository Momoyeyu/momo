import type { PerformanceCue } from "./performanceTypes";

// A request can outlive the subtitle. A new line cancels it first; this
// deadline only protects the current line from a decoder that never settles.
const DECODE_LIMIT_MS = 1000;
const MAX_PENDING = 3;

/** This clock owns only the drawing. Audio and subtitle progress never wait
 * for it. A cold first drawing gets a full beat from its first visible paint. */
export class ExpressionBeats {
  private hold = 0;
  private current?: { name: string | null; painted: boolean; until: number };
  private readonly queue: PerformanceCue[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private pausedAt?: number;

  constructor(private readonly show: (cue: PerformanceCue) => string) {}

  reset(holdMs = 0) {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.queue.length = 0;
    this.current = undefined;
    this.pausedAt = undefined;
    this.hold = holdMs;
  }

  private now() {
    return this.pausedAt ?? performance.now();
  }

  add(cue: PerformanceCue) {
    if (!this.hold) return this.show(cue);
    // Keep the opening and final poses when a model supplies too many changes.
    if (this.queue.length === MAX_PENDING) this.queue.pop();
    this.queue.push(cue);
    return this.advance() ?? "queued";
  }

  painted(name: string | null) {
    const beat = this.current;
    if (!beat || beat.painted || name !== beat.name) return;
    beat.painted = true;
    beat.until = this.now() + this.hold;
    this.advance();
  }

  unavailable(name: string) {
    if (!this.current || this.current.painted || this.current.name !== name) return;
    this.current = undefined;
    this.advance();
  }

  finishImmediately() {
    const last = this.queue.at(-1);
    this.reset();
    if (last) this.show(last);
  }

  pause(paused: boolean) {
    if (paused && this.pausedAt === undefined) {
      this.pausedAt = performance.now();
      clearTimeout(this.timer);
      this.timer = undefined;
    } else if (!paused && this.pausedAt !== undefined) {
      if (this.current) this.current.until += performance.now() - this.pausedAt;
      this.pausedAt = undefined;
      this.advance();
    }
  }

  private advance(): string | undefined {
    if (!this.queue.length || this.pausedAt !== undefined) return;
    clearTimeout(this.timer);
    const now = this.now();
    if (this.current && this.current.until > now) {
      this.timer = setTimeout(() => this.advance(), this.current.until - now);
      return;
    }
    const cue = this.queue.shift()!;
    const face = cue.expression;
    const name = face && face.intensity > 0 ? face.name : null;
    this.current = { name, painted: false, until: now + DECODE_LIMIT_MS };
    const result = this.show(cue);
    if (this.queue.length) this.advance();
    return result;
  }
}
