import { facePlate, gesturePlate, type Face, type Gesture } from "../portraits/cast";
import { ExpressionBeats } from "./expressionBeats";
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
  private readonly beats = new ExpressionBeats(cue => this.perform(cue));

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

  beginSentence(turnId: string, holdMs: number) {
    if (turnId === this.turnId) this.beats.reset(holdMs);
  }

  painted(face: Face | null) { this.beats.painted(face); }
  unavailable(face: Face) { this.beats.unavailable(face); }

  finishBeats() { this.beats.finishImmediately(); }

  pauseBeats(paused: boolean) {
    if (this.turnId === null) this.beats.reset();
    else this.beats.pause(paused);
  }

  endTurn(id: string) {
    if (id !== this.turnId) return;
    this.turnId = null;
    // Let an explicit expiry win if it arrives before the final beat.
    this.release = setTimeout(() => {
      this.beats.reset();
      this.face(null);
    }, 1200);
  }

  private face(request: PerformanceCue["expression"]) {
    clearTimeout(this.expiry);
    const intensity = request ? Math.max(0, Math.min(1, request.intensity)) : 0;
    const name = request && intensity > 0 ? request.name as Face : null;
    this.state = { name, intensity };
    this.setFace(name);
    if (name && request?.duration !== undefined && Number.isFinite(request.duration)) {
      this.expiry = setTimeout(() => this.face(null), Math.min(30, Math.max(.1, request.duration)) * 1000);
    }
  }

  apply(cue: PerformanceCue, turnId: string) {
    if (turnId !== this.turnId) return this.record(cue.id, "stale-turn");
    const face = cue.expression;
    if (face && (!Object.hasOwn(facePlate, face.name) || !Number.isFinite(face.intensity))) {
      // An invalid face cannot prevent a valid companion prop.
      return this.perform({ id: cue.id, offset: cue.offset, motion: cue.motion }, "expression-unavailable");
    }
    return "expression" in cue ? this.beats.add(cue) : this.perform(cue);
  }

  private perform(cue: PerformanceCue, result = "applied") {
    // A compound cue takes its prop timing from the new face.
    if ("expression" in cue) this.face(cue.expression);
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
    this.beats.reset();
    clearTimeout(this.release);
    this.motionSequence++;
    this.stopMotion();
    if (this.state.name) this.face(null);
  }
}
