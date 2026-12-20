import {envelope, heart, signalDuration, signalPoint, signature, tau} from './signal';

type Pen = CanvasRenderingContext2D;
type Inks = {base:string; paper:string; player:string; reply:string};
export type Signal = {enable(active: boolean): void; dispose(): void};

const size = 640;

// One registration mark at each of the four byte boundaries. Like the
// two rows of holes on the phone, each mark starts another letter of momo.
function perforations(pen: Pen, progress: number, ink: Inks) {
  pen.textAlign = 'center';
  pen.textBaseline = 'middle';
  pen.font = 'bold 15px monospace';
  for (let i = 0; i < signature.length; i++) {
    const p = signalPoint(i, progress);
    pen.save();
    pen.translate(p.x * 181, p.y * 181);
    pen.rotate((1 - p.transform + p.collapse) * (i % 2 ? .9 : -.9));
    pen.globalAlpha = p.light;
    pen.fillStyle = p.bit ? ink.reply : ink.player;
    pen.fillRect(-8, -10, 16, 21);
    pen.fillStyle = ink.base;
    pen.fillText(signature[i], 0, 1);
    if (i % 8 === 0) pen.fillRect(-6, -8, 12, 1.5);
    pen.restore();
  }
}

function foldedHeart(pen: Pen, progress: number, ink: Inks) {
  // Two colors meet at the crease. The two small impulses unfold it once.
  const unfolded = envelope(progress, .12, .44) * (1 - envelope(progress, .71, .93));
  if (unfolded <= 0) return;
  const beat = (center: number) => Math.exp(-(((progress - center) / .019) ** 2));
  const ratio = 1 + beat(.5) * .08 + beat(.56) * .045;
  pen.save();
  pen.scale(ratio, ratio);
  for (const dir of [-1, 1]) {
    pen.save();
    pen.scale(dir * unfolded, unfolded);
    pen.fillStyle = dir === -1 ? ink.player : ink.reply;
    pen.beginPath();
    const border = [0, 10, 26, 39, 57, 72, 89, 112, 126, 149, 158, 180];
    for (const degree of border) {
      const p = heart(degree * Math.PI / 180);
      pen.lineTo(p.x * 92, p.y * 92);
    }
    pen.closePath();
    pen.fill();
    pen.clip();
    pen.fillStyle = ink.base;
    pen.globalAlpha = .5;
    pen.beginPath();
    pen.moveTo(0, 90);
    pen.lineTo(100, -30);
    pen.lineTo(100, 92);
    pen.fill();
    pen.globalAlpha = dir === -1 ? .16 : .35;
    for (let row = 0; row < 25; row++) {
      for (let column = 0; column < 14; column++) {
        pen.fillRect(column * 7 + (row % 2) * 3, row * 7 - 86, 2, 2);
      }
    }
    pen.restore();
  }
  pen.restore();
}

function paint(pen: Pen, p: number, ink: Inks) {
  const open = envelope(p, 0, .23) * (1 - envelope(p, .79, 1));
  pen.save();
  // This is a piece of paper printed in three passes, never a true
  // notification. All positions are local to the fingertip of the silhouette.
  // The folded shape starts at the fingertip and descends onto her coat.
  pen.translate(49 * (1 - open), -112 * (1 - open) + 14 * open);
  pen.scale(open * .89, open * .89);
  if (open > 0) {
    pen.beginPath();
    for (let i = 0; i < 100; i++) {
      const t = tau * i / 100;
      const r = 195 + Math.cos(t * 9) * 2 + (i % 7) - (i % 4);
      pen.lineTo(Math.cos(t) * r, Math.sin(t) * r);
    }
    pen.closePath();
    pen.fillStyle = ink.base;
    pen.fill();
    pen.lineWidth = 1.4;
    pen.strokeStyle = ink.paper;
    pen.stroke();
    pen.save();
    pen.strokeStyle = ink.reply;
    pen.rotate(envelope(p, 0, .34) * .64);
    pen.setLineDash([2, 6]);
    pen.beginPath();
    pen.arc(0, 0, 187, 0, tau);
    pen.stroke();
    pen.restore();
    pen.save();
    pen.globalAlpha = envelope(p, 0, .12) * (1 - envelope(p, .74, .95));
    for (const side of [-1, 1]) {
      const draw = envelope(p, .08, .44);
      pen.beginPath();
      for (let i = 0; i <= 60 * draw; i++) {
        const q = heart(i * Math.PI / 60);
        pen.lineTo(q.x * side * 122, q.y * 122);
      }
      pen.strokeStyle = side < 0 ? ink.player : ink.reply;
      pen.lineWidth = 2.5;
      pen.stroke();
    }
    pen.restore();
    perforations(pen, p, ink);
    foldedHeart(pen, p, ink);
  }
  pen.restore();
}

/** The web and desktop hosts supply markup, visibility and translated copy.
 * Canvas is only allocated and animated while the player asks for the print. */
export function mountSignal(root: HTMLElement, onStart?: () => void): Signal | undefined {
  const canvas = root.querySelector<HTMLCanvasElement>('.sky-lights');
  const button = root.querySelector<HTMLButtonElement>('.heartlight');
  if (!button || !canvas) return;
  const pen = canvas.getContext('2d');
  if (!pen) { button.hidden = true; return; }

  const palette = getComputedStyle(root);
  const color = (name: string) => palette.getPropertyValue(name).trim();
  const inks = {
    base: color('--ink-base'), paper: color('--ink-paper'),
    player: color('--ink-mint'), reply: color('--ink-yellow'),
  };
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const lowData = (navigator as Navigator & {connection?: EventTarget & {saveData?: boolean}}).connection;
  let enabled = true;
  let visible = true;
  let start: number | undefined;
  let stopTimer = 0;
  let frame = 0;
  let pointerFrame = 0;
  let mouseX = 0;
  let mouseY = 0;
  const canShow = () => enabled && visible && !document.hidden;
  const still = () => reduced.matches || lowData?.saveData;

  const reset = () => {
    cancelAnimationFrame(pointerFrame);
    pointerFrame = 0;
    root.style.removeProperty('--sky-x');
    root.style.removeProperty('--sky-y');
  };
  const finish = () => {
    cancelAnimationFrame(frame);
    clearTimeout(stopTimer);
    start = undefined;
    root.removeAttribute('data-signal');
    button.setAttribute('aria-pressed', 'false');
    canvas.width = canvas.height = 0;
  };
  const render = (now: number) => {
    if (start === undefined || !canShow()) return finish();
    const p = still() ? .57 : Math.max(0, (now - start) / signalDuration);
    if (p >= 1) return finish();
    pen.clearRect(-size / 2, -size / 2, size, size);
    paint(pen, p, inks);
    if (!still()) frame = requestAnimationFrame(render);
  };
  const toggle = () => {
    if (start !== undefined || !canShow()) return finish();
    const width = Math.min(1240, Math.ceil(canvas.clientWidth * Math.min(devicePixelRatio, 2)));
    if (!width) return;
    canvas.width = canvas.height = width;
    pen.setTransform(width / size, 0, 0, width / size, width / 2, width / 2);
    start = performance.now();
    root.dataset.signal = 'answer';
    button.setAttribute('aria-pressed', 'true');
    stopTimer = window.setTimeout(finish, signalDuration);
    render(start);
    onStart?.();
  };
  const sync = () => {
    root.toggleAttribute('data-frozen', !canShow() || !!still());
    if (!canShow() || still()) reset();
    if (!canShow()) finish();
  };
  const changeMotion = () => { finish(); sync(); };
  const follow = (event: PointerEvent) => {
    if (event.pointerType !== 'mouse' || !canShow() || still()) return;
    mouseX = event.clientX;
    mouseY = event.clientY;
    if (pointerFrame) return;
    pointerFrame = requestAnimationFrame(() => {
      pointerFrame = 0;
      const box = root.getBoundingClientRect();
      if (!box.width || !box.height) return;
      root.style.setProperty('--sky-x', ((mouseX - box.left) / box.width - .5) * 25 + 'px');
      root.style.setProperty('--sky-y', ((mouseY - box.top) / box.height - .5) * 20 + 'px');
    });
  };
  const observer = new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    sync();
  });
  canvas.width = canvas.height = 0;
  observer.observe(root);
  sync();
  document.addEventListener('visibilitychange', sync);
  reduced.addEventListener('change', changeMotion);
  lowData?.addEventListener('change', changeMotion);
  root.addEventListener('pointermove', follow);
  root.addEventListener('pointerleave', reset);
  button.addEventListener('click', toggle);
  return {
    enable(active) {
      enabled = active;
      sync();
    },
    dispose() {
      enabled = false;
      reset();
      finish();
      observer.disconnect();
      document.removeEventListener('visibilitychange', sync);
      reduced.removeEventListener('change', changeMotion);
      lowData?.removeEventListener('change', changeMotion);
      root.removeEventListener('pointermove', follow);
      root.removeEventListener('pointerleave', reset);
      button.removeEventListener('click', toggle);
    },
  };
}
