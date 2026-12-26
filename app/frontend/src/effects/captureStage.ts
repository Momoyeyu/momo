import type { StageSnapshot } from "../services/desktopWindow";
import {captureFonts} from './captureFonts';
import {getStage} from '../stage/stage';
import {roomImages} from '../stage/roomTime';
import {PRESENCE_URL} from '../lib/presenceTransition';

/** A transient local texture, never persisted, uploaded or kept after navigation.
 * Lazy-loaded by hover/focus; the renderer only exists for the transition. */
export const prepareCapture=()=>import('html-to-image');
let titleAssets:Promise<void>|undefined;
export function prepareTitle(){
  titleAssets??=Promise.allSettled([PRESENCE_URL,'/brand/momo-mark.svg','/brand/momo-wordmark.svg'].map(src=>{
    const image=new Image();image.src=src;return image.decode();
  })).then(()=>{});
  return titleAssets;
}
export function warmCapture(node:HTMLElement){
  void prepareTitle();
  if (window.momoDesktop?.snapshotStage) return Promise.resolve('');
  void prepareCapture().catch(()=>{});
  return captureFonts(node).catch(()=> '');
}

// The full-bleed room photograph is opaque. Encoding the decorative grid
// underneath it adds a second large canvas and an extra decode / paint wait.
function coveredGrid(node: HTMLElement) {
  const room = node.querySelector<HTMLElement>(':scope > .chat-layer > .stage-scene');
  if (!room || !room.parentElement) return null;
  const style = getComputedStyle(room);
  const layer = getComputedStyle(room.parentElement);
  if (!style.backgroundImage.includes(roomImages.day) || style.backgroundSize !== 'cover' ||
      style.opacity !== '1' || layer.opacity !== '1' || style.visibility !== 'visible' ||
      !room.getClientRects().length) return null;
  return node.querySelector(':scope > .grid-backdrop');
}

// Computed values already contain the resolved theme and current animation
// frame. Input/transition rules need no copies in the static SVG texture.
let textureStyles: string[] | undefined;
function textureStyleProperties() {
  return textureStyles ??= Array.from(getComputedStyle(document.documentElement))
    .filter(name => !/^(--|animation-|transition-|view-transition-|scroll-|overscroll-|touch-|caret-|pointer-events$|cursor$|user-select$|will-change$)/.test(name));
}

// Only ask for the game rectangle. Browser zoom and Retina backing pixels
// need not match either the CSS viewport or the size of the actual texture.
async function viewTexture(node: HTMLElement, snapshot: StageSnapshot, expired: () => boolean) {
  const {left, top, width, height} = node.getBoundingClientRect();
  const bytes = await snapshot([
    Math.max(0, left / window.innerWidth), Math.max(0, top / window.innerHeight),
    Math.min(1, width / window.innerWidth), Math.min(1, height / window.innerHeight),
  ]);
  if (expired() || !bytes.byteLength) return null;
  const image = await createImageBitmap(new Blob([bytes], {type: "image/png"}));
  try {
    if (expired()) return null;
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(image, 0, 0);
    return canvas;
  } finally {
    image.close();
  }
}

async function domTexture(node: HTMLElement, expired: () => boolean) {
  const [{toCanvas}, fontEmbedCSS] = await Promise.all([prepareCapture(), warmCapture(node)]);
  if(expired())return null;
  const {width,height}=node.getBoundingClientRect();
  const grid = coveredGrid(node);
  return toCanvas(node,{width,height,pixelRatio:Math.min(1,1280/width),preferredFontFormat:'woff2',
    fontEmbedCSS, skipFonts: !fontEmbedCSS,
    includeStyleProperties: textureStyleProperties(),
    style:{position:'relative',inset:'0',margin:'0'},
    filter:element=>{
      if (expired() || element === grid) return false;
      if(element instanceof Element){
        if(element.matches('.tooltip-layer,.chat-entry-canvas,.glass-return-canvas,.tx-fx'))return false;
        const css=getComputedStyle(element);
        if(css.display==='none')return false;
        // The room retains all four photographs for its time-of-day fade.
        // Transparent, out-of-flow layers contribute no pixels or layout.
        if(css.opacity==='0' && (css.position==='absolute'||css.position==='fixed'))return false;
      }
      // Resolve the current pose before serializing its pixels into the clone.
      if(element instanceof HTMLCanvasElement && element.classList.contains('portrait-canvas'))getStage().renderForSnapshot();
      return true;
    },
  });
}

export async function captureStage(node: HTMLElement): Promise<HTMLCanvasElement | null> {
  const snapshot = window.momoDesktop?.snapshotStage;
  const start = performance.now();
  let timedOut = false;
  let timer = 0;
  const expired = () => timedOut;
  const deadline = new Promise<null>(resolve => {
    timer = window.setTimeout(() => {
      timedOut = true;
      performance.mark("momo-home-capture-timeout");
      resolve(null);
    }, 1400);
  });

  const render = snapshot ? viewTexture(node, snapshot, expired) : domTexture(node, expired);
  const work = render.then(canvas => {
    if (!timedOut || !canvas) return canvas;
    canvas.width = canvas.height = 0;
    return null;
  }).catch(() => {
    performance.mark("momo-home-capture-failed");
    return null;
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    performance.measure("momo-home-capture", {start, end: performance.now()});
  }
}
