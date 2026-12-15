import type { SceneEvent } from "../live2d/actor";
import { facePlate, gesturePlate, type Face, type Gesture, type Plate } from "./cast";

export interface Direction {
  face: Face | null;
  gesture: Gesture | null;
  events: ReadonlySet<SceneEvent>;
  preview: boolean;
  tapped: boolean;
}

/** One hand-drawn cel owns the whole silhouette. Never combine mismatched limbs.
 * Preview ignores scene events. During a turn, an earnest response outranks a prop. */
export function selectPlate({ face, gesture, events, preview, tapped }: Direction): Plate {
  if (!preview && (face === "concern" || face === "pout")) return facePlate[face];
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
