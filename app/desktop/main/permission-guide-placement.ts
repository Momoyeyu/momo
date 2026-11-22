import type { Rectangle } from "electron";

export function escortPosition(
  settings: Rectangle,
  area: Rectangle,
  width: number,
  height: number,
) {
  const gap = 8;
  const right = settings.x + settings.width;
  const bottom = settings.y + settings.height;
  const contentEdge =
    settings.x + Math.min(220, Math.round(settings.width * 0.29));
  const centered = contentEdge + (right - contentEdge - width) / 2;
  const areaRight = area.x + area.width;
  const areaBottom = area.y + area.height;
  let x: number, y: number, arrow: "up" | "left" | "right" | "down";
  if (bottom + gap + height <= areaBottom) {
    x = centered;
    y = bottom + gap;
    arrow = "up";
  } else if (right + gap + width <= areaRight) {
    x = right + gap;
    y = bottom - height;
    arrow = "left";
  } else if (settings.x - gap - width >= area.x) {
    x = settings.x - gap - width;
    y = bottom - height;
    arrow = "right";
  } else if (settings.y - gap - height >= area.y) {
    x = centered;
    y = settings.y - gap - height;
    arrow = "down";
  } else {
    // Occupy the lower-left of the settings window and keep its switches clear.
    x = settings.x + gap;
    y = bottom - height - gap;
    arrow = "right";
  }
  return {
    x: Math.round(Math.max(area.x, Math.min(x, areaRight - width))),
    y: Math.round(Math.max(area.y, Math.min(y, areaBottom - height))),
    arrow,
  };
}
