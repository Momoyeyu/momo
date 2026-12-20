const RELEASE_MS = 150;

/** A silent phoneme still owns the mouth. At the end of audio the drawn
 * closed mouth yields to the original expression after a short hold. */
export class SpeechMouth {
  private active = false;
  private value = 0;
  private releasedAt = -Infinity;
  set(value: number, active: boolean, now: number): void {
    if (!active && this.active) this.releasedAt = now;
    this.active = active;
    this.value = Math.max(0, Math.min(1, value));
  }
  sample(now: number): { value: number; weight: number } {
    return this.active ? { value: this.value, weight: 1 }
      : { value: 0, weight: Math.max(0, 1 - (now - this.releasedAt) / RELEASE_MS) };
  }
  releaseDeadline(now: number) {
    const at = this.releasedAt + RELEASE_MS;
    return !this.active && now < at ? at : Infinity;
  }
  clear(): void { this.active = false; this.value = 0; this.releasedAt = -Infinity; }
}
