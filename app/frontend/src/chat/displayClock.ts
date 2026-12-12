import {FRAME_MS} from "./subtitles";

/** A single wakeup for the next visible change. No ticks while the model or audio device is busy. */
export class DisplayClock {
  private frame?: number;
  private timer?: ReturnType<typeof setTimeout>;
  private dueAt = Infinity;

  constructor(private readonly draw: (firstFrame: boolean) => void) {}

  firstPaint() {
    if (typeof requestAnimationFrame !== "function") return this.schedule();
    this.stop();
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
      this.draw(true);
    });
  }

  schedule(delay = FRAME_MS) {
    if (this.frame !== undefined) return;
    // Preserve the original typewriter cadence when jumping over a dwell or pause.
    const duration = Math.max(1, Math.ceil(delay / FRAME_MS)) * FRAME_MS;
    const dueAt = performance.now() + duration;
    if (this.dueAt <= dueAt) return;
    clearTimeout(this.timer);
    this.dueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.dueAt = Infinity;
      this.draw(false);
    }, duration);
  }

  stop() {
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    clearTimeout(this.timer);
    this.frame = this.timer = undefined;
    this.dueAt = Infinity;
  }
}
