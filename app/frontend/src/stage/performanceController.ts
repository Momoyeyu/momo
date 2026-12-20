import { facePlate, gesturePlate, type Face, type Gesture } from "../portraits/cast";
import type { PerformanceCue, PresentationSnapshot } from "./performanceTypes";

export interface PerformanceTrace { cue: string; result: string; at: number }

/** Lifecycle policy inspired by AIRI's expression context (MIT); see THIRD_PARTY_NOTICES.md. */
export class PerformanceController {
  state: PresentationSnapshot["expressionState"] = { name: null, intensity: 0 };
  readonly trace: PerformanceTrace[] = [];
  private turnId: string | null = null;
  private expiry?: ReturnType<typeof setTimeout>;
  private release?: ReturnType<typeof setTimeout>;
  private motionSequence = 0;

  constructor(
    private readonly setFace: (face: Face | null) => void,
    private readonly play: (gesture: Gesture) => Promise<boolean>,
    private readonly stopMotion: () => void,
  ) {}

  record(cue: string, result: string) {
    this.trace.push({ cue, result, at: performance.now() });
    if (this.trace.length > 50) this.trace.shift();
    return result;
  }

  beginTurn(id: string) {
    if (id === this.turnId) return;
    // A short line may finish before the requested page decodes. Allow its
    // final beat until the next turn takes the stage, never into that turn.
    this.cancel();
    this.turnId = id;
  }

  endTurn(id: string) {
    if (id !== this.turnId) return;
    this.turnId = null;
    // Let an explicit expiry win if it arrives before the final beat.
    this.release = setTimeout(() => this.face(null), 1200);
  }

  private face(request: PerformanceCue["expression"]) {
    if (request && (!Object.hasOwn(facePlate, request.name) || !Number.isFinite(request.intensity))) return false;
    clearTimeout(this.expiry);
    clearTimeout(this.release);
    const intensity = request ? Math.max(0, Math.min(1, request.intensity)) : 0;
    const name = request && intensity > 0 ? request.name as Face : null;
    this.state = { name, intensity };
    this.setFace(name);
    if (name && request?.duration !== undefined && Number.isFinite(request.duration)) {
      this.expiry = setTimeout(() => this.face(null), Math.min(30, Math.max(.1, request.duration)) * 1000);
    }
    return true;
  }

  apply(cue: PerformanceCue, turnId: string) {
    if (turnId !== this.turnId) return this.record(cue.id, "stale-turn");
    // Apply expression first. A compound cue takes its reaction time from this face.
    let result = "applied";
    if ("expression" in cue && !this.face(cue.expression)) result = "expression-unavailable";
    if (cue.motion) {
      if (Object.hasOwn(gesturePlate, cue.motion)) {
        const sequence = ++this.motionSequence;
        const finish = (status: string) => {
          if (sequence === this.motionSequence) this.record(cue.id, status);
        };
        void this.play(cue.motion as Gesture).then(
          (ok) => finish(ok ? "motion-applied" : "motion-rejected"),
          () => finish("motion-failed"),
        );
      } else result = "motion-unavailable";
    }
    return this.record(cue.id, result);
  }

  cancel() {
    this.turnId = null;
    this.motionSequence++;
    this.stopMotion();
    if (this.state.name) this.face(null);
    else clearTimeout(this.release);
  }
}
