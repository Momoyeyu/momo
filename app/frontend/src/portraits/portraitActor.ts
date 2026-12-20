import type { SceneEvent, StageFrame } from "../stage/actor";
import { PerformanceController } from "../stage/performanceController";
import type { PerformanceCue } from "../stage/performanceTypes";
import type { SpeechMouth } from "../stage/speechMouth";
import { facePlate, gesturePlate, gestureMs, type Face, type Gesture, type Plate, type PortraitId } from "./cast";
import { Costume } from "./costume";
import { reactionMs, selectPlate } from "./direction";
import { expressionInk } from "./expressionInk";
import { composition, type Composition } from "./framing";
import { closeEyes, paperStand, pinLight, recallLight, voiceInk } from "./ink";

type GestureClock = {
  id: Gesture;
  start?: number;
  shownAt?: number;
  duration: number;
  reaction: number;
  superseded: boolean;
};
const MIN_PROP_MS = 820;

/** Visual-novel stage. Discrete hand-drawn poses share one registered page.
 * No continuous render loop, and no model or sound generation in this renderer. */
export class PortraitActor {
  readonly canvas = document.createElement("canvas");
  readonly controller: PerformanceController;
  private readonly pen: CanvasRenderingContext2D;
  private readonly reduced = matchMedia("(prefers-reduced-motion: reduce)");
  private readonly events = new Set<SceneEvent>();
  private costume!: Costume;
  get id() { return this.costume.id; }
  private frame?: Composition;
  private active = false;
  private timer?: number;
  private paint?: number;
  private blinkAt = Infinity;
  private tapAt = -Infinity;
  private recalledAt = -Infinity;
  private recalling = false;
  private gesture?: GestureClock;
  private plate: Plate = "listen";
  private mouth = -1;
  private face: Face | null = null;
  private intensity = 0;
  private blink = false;

  static async load(id: PortraitId, speech: SpeechMouth, signal: AbortSignal) {
    const actor = new PortraitActor(speech);
    try {
      await actor.dress(id, signal);
      return actor;
    } catch (error) {
      actor.release();
      throw error;
    }
  }

  /** The same cue vocabulary fits both outfits. Keep drawing and accepting cues
   * in the old one until the new page for the current pose is ready. */
  async dress(id: PortraitId, signal: AbortSignal) {
    signal.throwIfAborted();
    const next = new Costume(
      id,
      plate => {
        if (this.costume !== next) return;
        if (this.active && this.plate === plate) this.snapshot();
        this.refresh();
      },
      plate => plate === this.plate || !!this.gesture && gesturePlate[this.gesture.id] === plate,
    );
    signal.addEventListener("abort", next.release, { once: true });
    try {
      if (!await next.request("listen")) throw new Error("Portrait unavailable");
      // A pose may change while the neutral page or a previous pose is decoding.
      while (!next.image(this.plate) && !next.failed.has(this.plate)) {
        signal.throwIfAborted();
        await next.request(this.plate);
      }
      signal.throwIfAborted();
      this.costume?.release();
      this.costume = next;
      this.canvas.dataset.avatar = id;
      if (!next.image(this.plate)) {
        this.plate = "listen";
        this.face = null;
        this.intensity = 0;
      }
      if (this.gesture) void next.request(gesturePlate[this.gesture.id]);
      this.snapshot();
      this.refresh();
    } catch (error) {
      next.release();
      throw error;
    } finally {
      signal.removeEventListener("abort", next.release);
    }
  }

  private constructor(private readonly speech: SpeechMouth) {
    const pen = this.canvas.getContext("2d");
    if (!pen) throw new Error("Portrait canvas unavailable");
    this.pen = pen;
    this.canvas.dataset.renderer = "portrait";
    this.reduced.addEventListener("change", this.motionChanged);
    this.controller = new PerformanceController(
      face => {
        if (face) {
          this.costume.failed.delete(facePlate[face]);
          // A short first clause can finish while the prop is decoding.
          // Give the prop a visible beat, then return to the latest expression.
          // A serious turn must not keep a smiling prop on screen.
          if (face === "concern" || face === "pout") this.gesture = undefined;
          else if (this.gesture) this.gesture.superseded = true;
        }
        this.refresh();
      },
      id => {
        const { name, intensity } = this.controller.state;
        this.gesture = { id, duration: gestureMs[id], reaction: reactionMs(name, intensity), superseded: false };
        const plate = gesturePlate[id];
        this.costume.failed.delete(plate);
        this.refresh();
        return this.costume.request(plate);
      },
      () => {
        this.gesture = undefined;
        this.tapAt = -Infinity;
        this.refresh();
      },
    );
  }

  beginSentence(turn: string, hold: number, cues: PerformanceCue[]) {
    this.controller.beginSentence(turn, this.reduced.matches ? 0 : hold);
    if (!hold || this.reduced.matches) return;
    // Warm at most the first two drawings. The costume owns in-flight decodes
    // so a late image from a discarded outfit cannot replace the active page.
    let first: string | undefined;
    for (const cue of cues) {
      const name = cue?.expression?.name;
      if (!name || name === first || !Object.hasOwn(facePlate, name)) continue;
      void this.costume.request(facePlate[name as Face]);
      if (first) break;
      first = name;
    }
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

  private motionChanged = () => {
    if (this.reduced.matches) this.controller.finishBeats();
    this.refresh();
  };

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
      this.tapAt = this.recalledAt = -Infinity;
      this.recalling = this.sparkling = false;
      return;
    }
    this.blinkAt = performance.now() + 3200;
    this.draw();
    this.snapshot();
  }
  voiceChanged() { this.refresh(); }
  release() {
    this.active = false;
    this.unschedule();
    this.reduced.removeEventListener("change", this.motionChanged);
    this.controller.cancel();
    this.costume?.release();
    this.canvas.width = this.canvas.height = 0;
  }

  setScene(event: SceneEvent, active: boolean) {
    if (event === "recall") {
      this.recalledAt = active ? performance.now() : -Infinity;
      this.refresh();
      return;
    }
    if (active) {
      this.events.add(event);
      this.costume.failed.delete(selectPlate({face: null, gesture: null, events: this.events, tapped: false}));
    }
    else this.events.delete(event);
    this.refresh();
  }
  tap(x: number, y: number) {
    if (!this.frame) return;
    const {left, top, scale} = this.frame;
    const px = (x - left) / scale, py = (y - top) / scale;
    // Ignore taps on the room behind the portrait.
    if (px < 245 || px > 775 || py < 70 || py > 920) return;
    this.costume.failed.delete("letter");
    this.tapAt = performance.now();
    this.refresh();
  }

  visibleExpression() {
    return { name: this.face, intensity: this.intensity };
  }

  private draw = () => {
    this.paint = undefined;
    clearTimeout(this.timer);
    if (!this.frame || !this.active) return;
    const now = performance.now();
    const age = now - this.tapAt;
    const tapped = age < 1450;
    const animated = !this.reduced.matches;
    const {name, intensity} = this.controller.state;
    const face = name && intensity > 0 && !this.costume.failed.has(facePlate[name]) ? name : null;
    const gesture = this.gesture;
    const prop = gesture && gesturePlate[gesture.id];
    const end = gesture && gesture.start !== undefined
      ? Math.min(gesture.start + gesture.duration, gesture.superseded && gesture.shownAt !== undefined
          ? gesture.shownAt + MIN_PROP_MS : Infinity)
      : Infinity;
    const playing = gesture && prop && !this.costume.failed.has(prop) && now < end;
    if (gesture && !playing) this.gesture = undefined;
    const reaction = playing && face && animated && (gesture.start === undefined || now < gesture.start + gesture.reaction);
    let wanted = selectPlate({
      face, gesture: playing ? gesture.id : null, events: this.events, tapped,
    }, !!reaction);
    if (this.costume.failed.has(wanted)) wanted = "listen";
    let visibleFace = face;
    if (!this.costume.image(wanted)) {
      void this.costume.request(wanted);
      wanted = this.plate;
      visibleFace = this.face;
    } else if (playing && gesture.start === undefined && this.costume.image(prop)) {
      gesture.start = now;
    }
    if (playing && wanted === prop) gesture.shownAt ??= now;
    const visibleIntensity = visibleFace ? visibleFace === face ? intensity : this.intensity : 0;
    const audio = this.speech.sample(now);
    const mouth = audio.weight > 0
      ? Math.min(3, Math.round(audio.value * audio.weight * 3.8)) : -1;
    const canBlink = animated && wanted === "listen";
    if (now >= this.blinkAt + 115) this.blinkAt = now + 2900 + Math.random() * 3200;
    const blink = canBlink && now >= this.blinkAt;
    const sparkle = tapped && animated && age < 490;
    const recall = animated && now - this.recalledAt < 940;
    if (wanted !== this.plate || visibleFace !== this.face || visibleIntensity !== this.intensity ||
        mouth !== this.mouth || blink !== this.blink || sparkle || this.sparkling || recall || this.recalling) {
      this.plate = wanted;
      this.face = visibleFace;
      this.intensity = visibleIntensity;
      this.mouth = mouth;
      this.blink = blink;
      this.sparkling = sparkle;
      this.recalling = recall;
      this.snapshot();
    }
    if (name && this.costume.failed.has(facePlate[name])) this.controller.unavailable(name);
    else this.controller.painted(this.face);
    let next = Infinity;
    if (canBlink) next = this.blinkAt + (blink ? 115 : 0);
    if (playing && gesture.start !== undefined) {
      next = Math.min(next, reaction ? gesture.start + gesture.reaction : gesture.start + gesture.duration);
      if (gesture.superseded && gesture.shownAt !== undefined) {
        next = Math.min(next, gesture.shownAt + MIN_PROP_MS);
      }
    }
    if (tapped) next = Math.min(next, this.tapAt + 1450);
    // A stop can share this frame's timestamp and still report full weight.
    // Wake once at the release deadline even if the pose has no animation.
    next = Math.min(next, this.speech.releaseDeadline(now));
    if (sparkle || recall) this.refresh();
    else if (Number.isFinite(next)) this.timer = window.setTimeout(this.refresh, Math.max(1, next - now));
  };

  private sparkling = false;
  snapshot() {
    const page = this.costume.image(this.plate);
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
    if (this.recalling) recallLight(ctx, this.id, this.plate, (performance.now() - this.recalledAt) / 940);
    if (this.sparkling) pinLight(ctx, this.id, this.plate, Math.min(1, (performance.now() - this.tapAt) / 490));
    ctx.restore();
    this.canvas.dataset.plate = this.plate;
  }
}
