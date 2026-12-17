import type { ResourceCatalog } from "./controlCatalog";
import type { PerformanceController } from "./performanceController";
import type { PreviewPlayback } from "./previewPlayback";
import type { SpeechMouth } from "./speechMouth";

export type PreviewMode = "raw" | "composed";
export interface StageFrame {
  width: number;
  height: number;
  closeUp: boolean;
  preview: boolean;
  pet: boolean;
}
export interface Acting {
  readonly speech: SpeechMouth;
  readonly preview: boolean;
  readonly mode: PreviewMode;
  readonly channel: "expressions" | "motions" | null;
}

/** The session owns the host, cue revision, visibility and preview lease.
 * An actor owns only its rendering resources and its own playable controls. */
export interface StageActor {
  readonly canvas: HTMLCanvasElement;
  readonly catalog: ResourceCatalog;
  readonly controller: PerformanceController;
  fit(frame: StageFrame): void;
  run(active: boolean): void;
  snapshot(): void;
  stop(): void;
  release(): void;
  playback(): PreviewPlayback | null;
  visibleExpression?(): PerformanceController["state"];
  voiceChanged?(): void;
  setScene?(event: SceneEvent, active: boolean): void;
  tap?(x: number, y: number): void;
}

export type SceneEvent = "notebook" | "listening" | "game" | "welcome";
