import type { FaceIn } from "../api/types";
import type { PortraitId } from "../../../contracts/portraits";

export { DEFAULT_AVATAR, isPortrait, PORTRAITS, type PortraitId } from "../../../contracts/portraits";

// These names are the complete stage vocabulary. A mod can repaint a page,
// but never change its meaning or introduce instructions for the model.
export const facePlate = {
  happy: "happy", curious: "ear", surprised: "surprised", shy: "shy", pout: "pout", concern: "quiet",
} as const satisfies Record<NonNullable<FaceIn["name"]>, string>;

export const gesturePlate = {
  "show-letter": "letter", "open-journal": "notes", "hold-gamepad": "play",
} as const;

export type Face = keyof typeof facePlate;
export type Gesture = keyof typeof gesturePlate;
export type Plate = "listen" | typeof facePlate[Face] | typeof gesturePlate[Gesture];
export type PortraitSlot = Plate | "thumb";
export const gestureMs: Record<Gesture, number> = {
  "show-letter": 2700, "open-journal": 3200, "hold-gamepad": 3000,
};

export function portraitPath(id: PortraitId, plate: PortraitSlot) {
  return "portraits/" + id.slice(-2) + "/" + plate;
}

export function portraitUrl(id: PortraitId, plate: PortraitSlot) {
  return "/" + portraitPath(id, plate) + ".webp";
}
