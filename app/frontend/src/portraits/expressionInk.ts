import type { Face, Plate, PortraitId } from "./cast";
import { marks } from "./ink";

type Pen = CanvasRenderingContext2D;
type Cheeks = readonly [x1: number, y1: number, x2: number, y2: number];
type BlushPlate = "shy" | "happy" | "pout" | "letter" | "play" | "notes";

// Check against each portrait's original 1024 × 1536 page. Prop poses have
// their own facial landmarks, so a blush never floats between two drawings.
const cheeks: Record<PortraitId, Record<BlushPlate, Cheeks>> = {
  "momo-k1": {
    shy: [468, 270, 551, 252], happy: [477, 249, 575, 224], pout: [480, 249, 571, 232],
    play: [491, 264, 581, 238], notes: [513, 263, 592, 258], letter: [482, 258, 577, 242],
  },
  "momo-k2": {
    shy: [484, 318, 582, 297], happy: [475, 279, 599, 249], pout: [499, 301, 598, 279],
    play: [489, 304, 594, 277], notes: [507, 308, 606, 320], letter: [491, 302, 589, 288],
  },
};

function blush(pen: Pen, points: Cheeks, weight: number, shy: boolean, painted: boolean) {
  const [left, top, right, bottom] = points;
  const angle = Math.atan2(bottom - top, right - left);
  for (const [x, y] of [[left, top], [right, bottom]]) {
    pen.save();
    pen.translate(x,y);
    pen.rotate(angle);
    pen.scale(shy ? 37 : 27, shy ? 15 : 12);
    const glow = pen.createRadialGradient(0,0,0,0,0,1);
    const shade = painted && weight < .3 ? "#ffdac2" : "#ff615c";
    glow.addColorStop(0, shade);
    glow.addColorStop(1, shade + "00");
    pen.fillStyle = glow;
    pen.globalAlpha = painted ? Math.abs(weight - .3) * .8 : weight * (shy ? .55 : .4);
    pen.fillRect(-1,-1,2,2);
    pen.restore();
  }
}

/** A second ink pass carries the emotion onto the prop. It never splices
 * faces across drawings or moves the registered mouth used for speech. */
export function expressionInk(pen: Pen, id: PortraitId, plate: Plate, face: Face, weight: number) {
  if (weight <= 0) return;
  const anchor = cheeks[id];
  if (Object.hasOwn(anchor, plate) && (face === "shy" || face === "happy" || face === "pout")) {
    blush(pen, anchor[plate as BlushPlate], weight, face === "shy", plate === "shy");
  }
  if (face === "shy") return;
  const [x,y] = marks[id][plate].pin;
  pen.save();
  pen.translate(x + (id === "momo-k1" ? 77 : 94), y - 11);
  pen.globalAlpha = weight;
  pen.lineWidth = 4;
  pen.lineCap = "round";
  pen.lineJoin = "round";
  pen.strokeStyle = "#ffd68a";
  pen.fillStyle = "#ffdf96";
  switch (face) {
    case "happy":
      pen.fill(new Path2D("M0-25Q2-2 17 0Q2 2 0 25Q-2 2-17 0Q-2-2 0-25ZM26-30Q27-22 33-21Q27-20 26-12Q25-20 19-21Q25-22 26-30Z"));
      break;
    case "curious":
      pen.strokeStyle = "#9cdfcc";
      pen.stroke(new Path2D("M0-12Q14-3 10 10M10-25Q32-12 26 14"));
      break;
    case "surprised":
      pen.stroke(new Path2D("M-10-6L-15-29M3-4L16-31M15 6L34-7"));
      break;
    case "pout":
      pen.strokeStyle = "#ff997f";
      pen.stroke(new Path2D("M-12-7Q0-4 1-17M10-15Q6-4 19-2M16 7Q4 3 3 15M-6 14Q-3 3-15 1"));
      break;
    case "concern":
      pen.fillStyle = "#a3dcd7";
      pen.fill(new Path2D("M2-15C1-5-10 4-10 11C-10 24 10 24 10 11Q10 4 2-15Z"));
      break;
  }
  pen.restore();
}
