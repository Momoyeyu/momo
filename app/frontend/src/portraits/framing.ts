import type { StageFrame } from "../live2d/actor";

export const PAGE_WIDTH = 1024;
export const PAGE_HEIGHT = 1536;

export interface Composition { left: number; top: number; scale: number; ground: boolean }

function progress(height: number, from: number, to: number) {
  return Math.max(0, Math.min(1, (height - from) / (to - from)));
}

// Keep the feet beside the subtitles until they clear the entire dialogue.
// Both the canvas and the drawer use this one measurement, including when
// a 16:9 viewport has a fractional height.
export function fullShot(height: number) {
  const clearance = Math.max(height * .09, 32 + progress(height, 375, 588) * 180);
  const travel = progress(height, 588, 740);
  const center = travel * travel * (3 - 2 * travel);
  return { clearance, center };
}

export function composition({ width, height, closeUp, preview, pet }: StageFrame): Composition {
  const usableWidth = Math.max(1, width - (pet ? 56 : 0));
  const isolated = preview || pet;
  const maxScale = usableWidth * (isolated ? 1 : .81) / 744;
  if (closeUp) {
    const target = isolated ? height * 1.82 : Math.min(height * 1.79, Math.max(height * 1.3, (height - 186) * 2.18));
    const scale = Math.min(target / PAGE_HEIGHT, maxScale);
    return { left: (usableWidth - PAGE_WIDTH * scale) / 2, top: height * (isolated ? .022 : .137), scale, ground: false };
  }
  const {clearance, center} = fullShot(height);
  const foot = isolated ? height * .982 : height - clearance;
  const top = height * (isolated ? .022 : .09 + .04 * center);
  const scale = Math.min(Math.max(0, foot - top) / PAGE_HEIGHT, maxScale);
  const anchor = isolated ? .5 : .18 + .32 * center;
  return { left: usableWidth * anchor - PAGE_WIDTH * scale / 2, top: foot - PAGE_HEIGHT * scale, scale, ground: !isolated };
}
