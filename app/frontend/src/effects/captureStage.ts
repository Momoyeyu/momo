import {captureFonts} from './captureFonts';
import {getStage} from '../live2d/stage';
import {roomImages} from '../live2d/roomTime';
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

export async function captureStage(node:HTMLElement):Promise<HTMLCanvasElement|null>{
  let expired=false,timer=0;
  const start=performance.now();
  const work=Promise.all([prepareCapture(),warmCapture(node)]).then(([{toCanvas},fontEmbedCSS])=>{
    if(expired)return null;
    const {width,height}=node.getBoundingClientRect();
    const grid = coveredGrid(node);
    return toCanvas(node,{width,height,pixelRatio:Math.min(1,1280/width),preferredFontFormat:'woff2',
      fontEmbedCSS, skipFonts: !fontEmbedCSS,
      includeStyleProperties: textureStyleProperties(),
      style:{position:'relative',inset:'0',margin:'0'},
      filter:element=>{
        if (expired || element === grid) return false;
        if(element instanceof Element){
          if(element.matches('.tooltip-layer,.chat-entry-canvas,.glass-return-canvas,.tx-fx'))return false;
          const css=getComputedStyle(element);
          if(css.display==='none')return false;
          // The room retains all four photographs for its time-of-day fade.
          // Transparent, out-of-flow layers contribute no pixels or layout.
          if(css.opacity==='0' && (css.position==='absolute'||css.position==='fixed'))return false;
        }
        // WebGL discards its buffer between paints. Repaint in the same task
        // immediately before html-to-image serializes this particular canvas.
        if(element instanceof HTMLCanvasElement && element.classList.contains('live2d-canvas'))getStage().renderForSnapshot();
        return true;
      },
    });
  }).then(canvas=>{if(expired&&canvas){canvas.width=0;canvas.height=0;return null;}return canvas;}).catch(()=>{performance.mark('momo-home-capture-failed');return null;});
  const deadline=new Promise<null>(resolve=>{timer=window.setTimeout(()=>{expired=true;performance.mark('momo-home-capture-timeout');resolve(null);},1400);});
  const result=await Promise.race([work,deadline]);clearTimeout(timer);performance.measure('momo-home-capture',{start,end:performance.now()});return result;
}
