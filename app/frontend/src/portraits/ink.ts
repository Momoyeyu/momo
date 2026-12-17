import { signature } from "../art/signal";
import type { Plate, PortraitId } from "./cast";

type Point = [x: number, y: number];
type Mouth = [x: number, y: number, width: number, angle: number];
interface Registration {
  mouth: Mouth;
  pin: Point;
}

// Landmarks are measured in original page pixels, not CSS coordinates.
// A separate plate for each reaction avoids stretching the artwork.
export const marks: Record<PortraitId, Record<Plate, Registration>> = {
  "momo-k1": {
    listen:    { mouth: [530, 274, 34, -.13], pin: [584, 154] },
    letter:    { mouth: [537, 270, 37, -.25], pin: [590, 155] },
    notes:     { mouth: [555, 283, 32, -.04], pin: [612, 157] },
    play:      { mouth: [544, 268, 40, -.33], pin: [583, 152] },
    ear:       { mouth: [532, 282, 21, -.29], pin: [570, 150] },
    happy:     { mouth: [536, 267, 48, -.29], pin: [580, 148] },
    shy:       { mouth: [516, 288, 33, -.28], pin: [558, 159] },
    surprised: { mouth: [528, 272, 22, -.16], pin: [585, 154] },
    quiet:     { mouth: [537, 278, 24, -.17], pin: [588, 153] },
    pout:      { mouth: [528, 265, 22, -.08], pin: [586, 149] },
  },
  "momo-k2": {
    listen:    { mouth: [535, 302, 36, -.2],  pin: [613, 161] },
    letter:    { mouth: [545, 304, 44, -.22], pin: [625, 162] },
    notes:     { mouth: [553, 328, 34, .14],  pin: [649, 185] },
    play:      { mouth: [550, 298, 45, -.33], pin: [605, 148] },
    ear:       { mouth: [507, 312, 22, -.21], pin: [554, 143] },
    happy:     { mouth: [545, 287, 65, -.22], pin: [609, 146] },
    shy:       { mouth: [538, 322, 31, -.28], pin: [594, 173] },
    surprised: { mouth: [540, 302, 26, -.04], pin: [627, 155] },
    quiet:     { mouth: [538, 312, 20, -.1],  pin: [605, 152] },
    pout:      { mouth: [560, 296, 26, -.17], pin: [623, 157] },
  },
};

type Pen = CanvasRenderingContext2D;
const lash = "#261721";
const lids = {
  "momo-k1": [
    ["M445 217Q471 198 499 213C515 238 503 259 473 252Q451 246 448 230Z",
     "M441 231C454 236 476 246 501 230C482 249 460 243 448 238L450 237Z",
     "M464 226Q479 219 494 224"],
    ["M540 215L544 207Q549 208 552 208L546 204Q554 198 571 199L592 204C592 226 582 237 562 241C548 244 541 231 540 215Z",
     "M543 223C555 227 575 223 592 211L586 218L590 217C571 232 551 230 543 223Z",
     "M548 216Q561 207 578 209"],
  ],
  "momo-k2": [
    ["M424 225Q453 204 485 213C514 229 512 270 503 282Q489 301 467 291C441 284 425 269 424 246Z",
     "M407 236L428 243L421 239Q461 266 505 244Q469 278 423 252Q413 248 407 236Z",
     "M444 233Q469 222 488 231"],
    ["M543 216L552 215L550 207Q565 197 582 201L617 213C621 252 609 277 578 281C549 281 538 253 543 216Z",
     "M546 239Q591 252 618 218L615 225L629 215C622 243 580 264 546 239Z",
     "M559 222Q577 211 599 216"],
  ],
} as const;

/** The two eyelids follow different ink contours. Only the lashes and a
 * faint crease are redrawn, without changing the shape of the cheeks. */
export function closeEyes(pen: Pen, id: PortraitId) {
  const fine = id === "momo-k1";
  pen.save();
  pen.fillStyle = fine ? "#442a35" : "#44273a";
  pen.fill(new Path2D(fine
    ? "M432 227L446 219L449 232ZM589 204L604 199L595 212L590 212Z"
    : "M402 229L419 231L424 243L405 239ZM614 209L636 203L614 224Z"));
  for (const [area, line, crease] of lids[id]) {
    const cover = new Path2D(area);
    const shade = pen.createLinearGradient(0, 200, 0, fine ? 247 : 280);
    shade.addColorStop(0, fine ? "#fbcbb2" : "#fbcaae");
    shade.addColorStop(1, fine ? "#fad0b7" : "#fbd0b3");
    pen.fillStyle = shade;
    pen.fill(cover);
    pen.strokeStyle = "#c980676b";
    pen.lineWidth = fine ? 1 : 1.5;
    pen.stroke(new Path2D(crease));
    pen.fillStyle = lash;
    pen.fill(new Path2D(line));
  }
  pen.restore();
}

/** Four stepped mouth drawings. The audio player owns the exposure time,
 * including rests. On release the plate's original expression takes over. */
export function voiceInk(pen: Pen, id: PortraitId, plate: Plate, aperture: number) {
  const [x,y,width,angle] = marks[id][plate].mouth;
  const round = plate === "ear" || plate === "surprised";
  const gentle = plate === "quiet" || plate === "pout";
  const thick = id === "momo-k2";
  const laughing = plate === "happy";
  const height = [0, .19, .38, .6][aperture] * width;
  pen.save();
  pen.translate(x, y);
  pen.rotate(angle);
  // Feather the skin under the mouth only. Do not erase the jaw or blush.
  pen.scale(width, width);
  const blend = pen.createRadialGradient(0, 0, .56, 0, 0, .74);
  const skin = thick ? "#fcd0b3" : "#f9d3ba";
  blend.addColorStop(0, skin);
  blend.addColorStop(1, skin + "00");
  pen.save();
  pen.scale(1, laughing ? .94 : round ? 1.13 : plate === "pout" ? .99 : .54);
  pen.fillStyle = blend;
  pen.fillRect(-.75, -.75, 1.5, 1.5);
  pen.restore();
  pen.scale(1 / width, 1 / width);
  pen.lineWidth = thick ? 2.25 : 1.5;
  pen.lineJoin = "round";
  pen.lineCap = "round";
  pen.strokeStyle = lash;
  const edge = width * (round ? .31 : .42);
  const curve = gentle ? -2.5 : round ? 0 : width * .18;
  const outline = new Path2D();
  outline.moveTo(-edge, -height * .35);
  outline.quadraticCurveTo(0, curve - height * .45, edge, -height * .35);
  if (aperture) {
    outline.bezierCurveTo(edge * .78, height, -edge * .78, height, -edge, -height * .35);
    pen.fillStyle = "#753c3b";
    pen.fill(outline);
    pen.save();
    pen.clip(outline);
    pen.fillStyle = "#f4977c";
    pen.beginPath();
    pen.ellipse(0, height * .68, edge, height * .59, 0, 0, Math.PI * 2);
    pen.fill();
    if (aperture > 1 && (laughing || plate === "letter" || plate === "play")) {
      const corner = edge * .35;
      pen.fillStyle = "#fff9ed";
      pen.beginPath();
      pen.moveTo(corner, -.5 * height);
      pen.lineTo(corner + width * .105, height * .008);
      pen.lineTo(edge, -.5 * height);
      pen.fill();
    }
    pen.restore();
  }
  pen.stroke(outline);
  pen.restore();
}

export function pinLight(pen: Pen, id: PortraitId, plate: Plate, progress: number) {
  const [x,y] = marks[id][plate].pin;
  const glow = Math.sin(Math.PI * progress);
  pen.save();
  pen.translate(x + (progress - .5) * 30, y - 12);
  pen.scale(glow, glow);
  pen.fillStyle = "#fffae1";
  pen.fill(new Path2D("M0-16Q1-1 13 0Q1 1 0 16Q-1 1-13 0Q-1-1 0-16Z"));
  pen.restore();
}

// A four-byte echo of the bookmark on the nameplate. Perforations travel
// along the outer edge of the hairpin, never across the actor's eyes.
export function recallLight(pen: Pen, id: PortraitId, plate: Plate, progress: number) {
  if (progress < 0 || progress >= 1) return;
  const [x,y] = marks[id][plate].pin;
  const weight = Math.sin(progress * Math.PI);
  pen.save();
  pen.translate(x,y);
  const light = pen.createRadialGradient(0,0,3,0,0,78);
  light.addColorStop(0, "#ffeb9bc7");
  light.addColorStop(1, "#ffbd5900");
  pen.globalAlpha = weight;
  pen.fillStyle = light;
  pen.fillRect(-78,-78,156,156);
  pen.fillStyle = "#ffedb3";
  for (let i=0; i<signature.length; i++) {
    const arrival = i / (signature.length - 1);
    const exposure = Math.max(0, 1 - Math.abs(progress * 1.55 - arrival - .28) / .3);
    if (!exposure) continue;
    const a = (arrival - .66) * 4;
    const r = (signature[i] === "1" ? 49 : 42) + 6 * (1-weight);
    pen.globalAlpha = exposure * weight;
    pen.beginPath();
    pen.arc(Math.cos(a)*r,Math.sin(a)*r,2.35,0,Math.PI*2);
    pen.fill();
  }
  pen.restore();
  pinLight(pen, id, plate, progress);
}

// A folded ticket under the shoes carries the same four bytes as the
// nameplate. Draw behind the figure so that both feet cover the fold.
export function paperStand(pen: Pen) {
  pen.save();
  pen.translate(512, 1506);
  pen.fillStyle = "#2119266e";
  pen.beginPath();
  pen.ellipse(0, 24, 328, 29, 0, 0, Math.PI * 2);
  pen.fill();

  pen.lineJoin = "round";
  pen.lineWidth = 4;
  pen.strokeStyle = "#2d2435";
  const fold = new Path2D("M-312 8L-291 35 284 35 312 8Z");
  pen.fillStyle = "#946239";
  pen.fill(fold);
  pen.stroke(fold);
  const card = new Path2D("M-312 8L-240-37 -139-38 238-37 312 8 180 11 -96 9Z");
  pen.fillStyle = "#efc17c";
  pen.fill(card);
  pen.stroke(card);
  pen.strokeStyle = "#996332";
  pen.lineWidth = 2;
  pen.setLineDash([9, 5]);
  pen.beginPath();
  pen.moveTo(-236, -27);
  pen.lineTo(236, -27);
  pen.stroke();
  pen.fillStyle = "#442f3a";
  for (let i = 0; i < signature.length; i++) {
    const x = -252 + 15 * i + 13 * Math.floor(i / 8);
    pen.fillRect(x, signature[i] === "1" ? 15 : 23, 6, 5);
  }
  pen.fillStyle = "#3d24378f";
  pen.beginPath();
  pen.ellipse(0, -1, 160, 15, 0, 0, Math.PI * 2);
  pen.fill();
  pen.restore();
}
