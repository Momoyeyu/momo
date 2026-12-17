import type { SceneEvent } from "../live2d/actor";
import { facePlate, gesturePlate, type Face, type Gesture, type Plate } from "./cast";

export interface Direction {
  face: Face | null;
  gesture: Gesture | null;
  events: ReadonlySet<SceneEvent>;
  preview: boolean;
  tapped: boolean;
}

// Hold a reaction for one beat before the prop enters. The beat lives
// inside the authored gesture duration and never delays the next cue.
export function reactionMs(face: Face | null, intensity: number) {
  if (!face) return 0;
  const earnest = face === "concern" || face === "pout";
  return (earnest ? 690 : 320) + Math.round(intensity * 340);
}

export function selectPlate({ face, gesture, events, preview, tapped }: Direction, reaction = !!face): Plate {
  if (face && reaction) return facePlate[face];
  if (gesture) return gesturePlate[gesture];
  if (face) return facePlate[face];
  if (!preview) {
    if (events.has("notebook")) return "notes";
    if (events.has("game")) return "play";
    if (events.has("listening")) return "ear";
    if (tapped || events.has("welcome")) return "letter";
  }
  return "listen";
}
