import type { Acting, SceneEvent, StageActor, StageFrame } from "../live2d/actor";
import type { ResourceCatalog, RuntimeResource } from "../live2d/controlCatalog";
import { PerformanceController } from "../live2d/performanceController";
import type { PreviewPlayback } from "../live2d/previewPlayback";
import { faces, gestures, facePlate, gesturePlate, portraitUrl, type Face, type Gesture, type Plate, type PortraitId } from "./cast";
import { reactionMs, selectPlate } from "./direction";
import { expressionInk } from "./expressionInk";
import { composition, PAGE_HEIGHT, PAGE_WIDTH, type Composition } from "./framing";
import { closeEyes, paperStand, pinLight, voiceInk } from "./ink";

function resource(name: string): RuntimeResource {
  return {name, fileName: name, aliases: [], parameterIds: []};
}

async function readPlate(id: PortraitId, plate: Plate, signal: AbortSignal) {
  signal.throwIfAborted();
  const image = new Image();
  const cancel = () => { image.removeAttribute("src"); };
  signal.addEventListener("abort", cancel, {once: true});
  try {
    image.src = portraitUrl(id, plate);
    await image.decode();
    signal.throwIfAborted();
    if (image.naturalWidth !== PAGE_WIDTH || image.naturalHeight !== PAGE_HEIGHT) {
      throw new Error("Unexpected portrait dimensions");
    }
    return image;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

type GestureClock = { id: Gesture; start?: number; duration: number; reaction: number };

/** Visual-novel stage. Discrete hand-drawn poses share one registered page.
 * No continuous render loop, and no model or sound generation in this renderer. */
export class PortraitActor implements StageActor {
  readonly canvas = document.createElement("canvas");
  readonly catalog: ResourceCatalog;
  readonly controller: PerformanceController;
  private readonly pen: CanvasRenderingContext2D;
  private readonly stopReading = new AbortController();
  private readonly reduced = matchMedia("(prefers-reduced-motion: reduce)");
  private readonly events = new Set<SceneEvent>();
  private readonly images = new Map<Plate, HTMLImageElement>();
  private readonly pending = new Map<Plate, Promise<boolean>>();
  private readonly failed = new Set<Plate>();
  private frame?: Composition;
  private active = false;
  private timer?: number;
  private paint?: number;
  private blinkAt = Infinity;
  private tapAt = -Infinity;
  private gesture?: GestureClock;
  private plate: Plate = "listen";
  private mouth = -1;
  private face: Face | null = null;
  private intensity = 0;
  private blink = false;

  static async load(id: PortraitId, acting: Acting, signal: AbortSignal) {
    const neutral = await readPlate(id, "listen", signal);
    return new PortraitActor(id, acting, neutral);
  }

  private constructor(private id: PortraitId, private acting: Acting, neutral: HTMLImageElement) {
    const pen = this.canvas.getContext("2d");
    if (!pen) throw new Error("Portrait canvas unavailable");
    this.pen = pen;
    this.canvas.dataset.renderer = "portrait";
    this.images.set("listen", neutral);
    this.reduced.addEventListener("change", this.refresh);
    const names = Object.keys(faces);
    this.catalog = {
      expressions: names.map(resource),
      motions: Object.entries(gestures).map(([name, entry]) => ({...resource(name), duration: entry[3]})),
    };
    this.controller = new PerformanceController(
      names.map(name => ({name, parameters: []})),
      {set: (definition, intensity) => {
        if (definition && intensity > 0) {
          this.failed.delete(facePlate[definition.name as Face]);
          // A later face cue takes precedence over an earlier prop.
          this.gesture = undefined;
        }
        this.refresh();
      }, clear: this.refresh},
      async name => {
        if (!Object.hasOwn(gestures, name)) return false;
        const id = name as Gesture;
        const { name: face, intensity } = this.controller.state;
        this.gesture = {
          id, duration: gestures[id][3] * 1000,
          reaction: intensity ? reactionMs(face as Face, intensity) : 0,
        };
        const plate = gesturePlate[id];
        this.failed.delete(plate);
        this.refresh();
        return this.request(plate);
      },
    );
  }

  fit(frame: StageFrame) {
    const resolution = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(frame.width * resolution), h = Math.round(frame.height * resolution);
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.canvas.dataset.shot = frame.closeUp ? "close" : "full";
    this.frame = composition(frame);
    this.pen.setTransform(resolution, 0, 0, resolution, 0, 0);
    this.snapshot();
    this.refresh();
  }

  private refresh = () => {
    if (!this.active || this.paint !== undefined) return;
    this.paint = requestAnimationFrame(this.draw);
  };

  private unschedule() {
    clearTimeout(this.timer);
    if (this.paint !== undefined) cancelAnimationFrame(this.paint);
    this.paint = undefined;
  }

  run(active: boolean) {
    if (active === this.active) return;
    this.active = active;
    if (!active) {
      this.unschedule();
      this.blink = false;
      this.tapAt = -Infinity;
      return;
    }
    this.blinkAt = performance.now() + 3200;
    this.draw();
    this.snapshot();
  }
  voiceChanged() { this.refresh(); }
  stop() {
    this.gesture = undefined;
    this.tapAt = -Infinity;
    this.refresh();
  }
  release() {
    this.active = false;
    this.unschedule();
    this.reduced.removeEventListener("change", this.refresh);
    this.controller.cancel();
    this.stopReading.abort();
    this.images.clear();
    this.canvas.width = this.canvas.height = 0;
  }

  setScene(event: SceneEvent, active: boolean) {
    if (active) {
      this.events.add(event);
      this.failed.delete(selectPlate({face: null, gesture: null, events: this.events, preview: false, tapped: false}));
    }
    else this.events.delete(event);
    this.refresh();
  }
  tap(x: number, y: number) {
    if (!this.frame) return;
    const {left, top, scale} = this.frame;
    const px = (x - left) / scale, py = (y - top) / scale;
    // Ignore empty wallpaper, unlike the old full-window click handler.
    if (px < 245 || px > 775 || py < 70 || py > 920) return;
    this.failed.delete("letter");
    this.tapAt = performance.now();
    this.refresh();
  }

  visibleExpression() {
    return { name: this.face, intensity: this.intensity };
  }

  playback(): PreviewPlayback | null {
    const face = this.controller.state.name as Face | null;
    if (this.acting.channel === "expressions" && face) {
      if (this.failed.has(facePlate[face])) return { phase: "failed", progress: 0 };
      return this.face === face ? { phase: "finished", progress: 1 } : { phase: "loading", progress: 0 };
    }
    if (!this.gesture) return null;
    const {start, duration, id} = this.gesture;
    if (this.failed.has(gesturePlate[id])) return { phase: "failed", progress: 0 };
    if (start === undefined) return { phase: "loading", progress: 0 };
    const progress = Math.min(1, (performance.now() - start) / duration);
    return { phase: progress === 1 ? "finished" : "playing", progress };
  }

  /** Keep neutral, current and two recently-used drawings, not a whole wardrobe. */
  private request(plate: Plate): Promise<boolean> {
    if (this.images.has(plate)) return Promise.resolve(true);
    const pending = this.pending.get(plate);
    if (pending) return pending;
    const {signal} = this.stopReading;
    const task = readPlate(this.id, plate, signal).then(image => {
      if (signal.aborted) return false;
      this.images.set(plate, image);
      const prop = this.gesture && gesturePlate[this.gesture.id];
      for (const old of this.images.keys()) {
        if (this.images.size <= 4) break;
        if (old !== "listen" && old !== this.plate && old !== prop) this.images.delete(old);
      }
      return true;
    }, () => {
      if (!signal.aborted) this.failed.add(plate);
      return false;
    }).finally(() => {
      this.pending.delete(plate);
      this.refresh();
    });
    this.pending.set(plate, task);
    return task;
  }

  private draw = () => {
    this.paint = undefined;
    clearTimeout(this.timer);
    if (!this.frame || !this.active) return;
    const now = performance.now();
    const age = now - this.tapAt;
    const tapped = age < 1450;
    const animated = !this.reduced.matches;
    const {preview, speech} = this.acting;
    const {name, intensity} = this.controller.state;
    const face = name && intensity > 0 && !this.failed.has(facePlate[name as Face]) ? name as Face : null;
    const gesture = this.gesture;
    const prop = gesture && gesturePlate[gesture.id];
    const playing = gesture && prop && !this.failed.has(prop)
      && (gesture.start === undefined || now < gesture.start + gesture.duration);
    const reaction = playing && face && animated && (gesture.start === undefined || now < gesture.start + gesture.reaction);
    let wanted = selectPlate({
      face, gesture: playing ? gesture.id : null, events: this.events, preview, tapped,
    }, !!reaction);
    if (this.failed.has(wanted)) wanted = "listen";
    let visibleFace = face;
    if (!this.images.has(wanted)) {
      void this.request(wanted);
      wanted = this.plate;
      visibleFace = this.face;
    } else if (playing && gesture.start === undefined && this.images.has(prop)) {
      gesture.start = now;
    }
    const visibleIntensity = visibleFace ? visibleFace === face ? intensity : this.intensity : 0;
    const audio = speech.sample(now);
    const mouth = !preview && audio.weight > 0
      ? Math.min(3, Math.round(audio.value * audio.weight * 3.8)) : -1;
    const canBlink = animated && !preview && wanted === "listen";
    if (now >= this.blinkAt + 115) this.blinkAt = now + 2900 + Math.random() * 3200;
    const blink = canBlink && now >= this.blinkAt;
    const sparkle = tapped && animated && age < 490;
    if (wanted !== this.plate || visibleFace !== this.face || visibleIntensity !== this.intensity ||
        mouth !== this.mouth || blink !== this.blink || sparkle || this.sparkling) {
      this.plate = wanted;
      this.face = visibleFace;
      this.intensity = visibleIntensity;
      this.mouth = mouth;
      this.blink = blink;
      this.sparkling = sparkle;
      this.snapshot();
    }
    let next = Infinity;
    if (canBlink) next = this.blinkAt + (blink ? 115 : 0);
    if (playing && gesture.start !== undefined) {
      next = Math.min(next, gesture.start + (reaction ? gesture.reaction : gesture.duration));
    }
    if (tapped) next = Math.min(next, this.tapAt + 1450);
    if (audio.weight > 0 && audio.weight < 1) next = Math.min(next, now + 32);
    if (sparkle) this.refresh();
    else if (Number.isFinite(next)) this.timer = window.setTimeout(this.refresh, Math.max(1, next - now));
  };

  private sparkling = false;
  snapshot() {
    const page = this.images.get(this.plate);
    if (!this.frame || !page) return;
    const {left, top, scale, ground} = this.frame;
    const ctx = this.pen;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.save();
    ctx.translate(left, top);
    ctx.scale(scale, scale);
    ctx.imageSmoothingQuality = "high";
    if (ground) paperStand(ctx);
    ctx.drawImage(page, 0, 0);
    if (this.face) expressionInk(ctx, this.id, this.plate, this.face, this.intensity);
    if (this.blink) closeEyes(ctx, this.id);
    if (this.mouth >= 0) voiceInk(ctx, this.id, this.plate, this.mouth);
    if (this.sparkling) pinLight(ctx, this.id, this.plate, Math.min(1, (performance.now() - this.tapAt) / 490));
    ctx.restore();
    this.canvas.dataset.plate = this.plate;
  }
}
