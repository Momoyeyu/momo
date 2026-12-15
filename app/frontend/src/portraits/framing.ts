import type { StageFrame } from "../live2d/actor";

export const PAGE_WIDTH = 1024;
export const PAGE_HEIGHT = 1536;

export interface Composition { left: number; top: number; scale: number; ground: boolean }

/** The face and envelope must stay above the dialogue even at 640 × 360.
 * Never query a transient dialogue element: it leaves the DOM between pages. */
export function composition({ width, height, closeUp, preview, pet }: StageFrame): Composition {
  const usableWidth = Math.max(1, width - (pet ? 56 : 0));
  const maxWidth = usableWidth * (pet || preview ? 1 : .81);
  const beside = !closeUp && !preview && !pet && height <= 620;
  const foot = preview || pet ? height * .982 : beside ? height * .92 : Math.min(height * .84, height - 196);
  const top = height * (preview || pet ? .022 : closeUp ? .137 : beside ? .09 : .127);
  // Only the inner 740 units of the transparent plate are occupied.
  const maxScale = maxWidth / 744;
  let scale: number;
  if (closeUp) {
    const target = preview || pet ? height * 1.82 : Math.min(height * 1.79, Math.max(height * 1.3, (height - 186) * 2.18));
    scale = Math.min(target / PAGE_HEIGHT, maxScale);
  } else {
    scale = Math.min(Math.max(0, foot - top) / PAGE_HEIGHT, maxScale);
  }
  return {
    scale,
    left: usableWidth * (beside ? .175 : .5) - PAGE_WIDTH * scale / 2,
    top: closeUp ? top : foot - PAGE_HEIGHT * scale,
    ground: !pet && !preview && !closeUp,
  };
}
