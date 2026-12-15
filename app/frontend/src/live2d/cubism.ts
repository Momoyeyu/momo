import { desktop } from "../services/runtime";
import type { Acting, StageActor, StageFrame } from "./actor";
import type { AvatarMeta } from "../lib/types";
import { motionPlayback, type MotionPlaybackEntry, type PreviewPlayback } from "./previewPlayback";
import { ensureIdleGroup, parseExpression, type ResourceCatalog, type RuntimeResource } from "./controlCatalog";
import { clampModelParameters, ParameterMixer } from "./parameterMixer";
import { PerformanceController } from "./performanceController";
import { Application } from "pixi.js";
// Native WebViews keep strict CSP; this installs Pixi's static shader synchronizers.
import "@pixi/unsafe-eval";
import { getBlob } from "../lib/idb";
import { makeAvatarSource, wireZipLoader } from "./avatarZip";

const DEFAULT_CORE_URL =
  "/live2d/live2dcubismcore.min.js";
const DEFAULT_AVATAR_URL = "/live2d/hiyori/Hiyori.model3.json";
const CORE_TIMEOUT_MS = 30000;
const FALLBACK_DIALOG_ZONE_H = 140;
/** 模型高度占可用高度（窗口高 - 对话框区）的比例。 */
const MODEL_HEIGHT_FRAC = 0.85;
/** 右侧留给面板/菜单：模型水平中心落在窗口宽度的偏左位置。 */
const MODEL_CENTER_X_FRAC = 0.5;

let corePromise: Promise<void> | null = null;

/** Cubism Core script url（VITE_MOMO_CUBISM_CORE_URL 可换自建镜像）。 */
function cubismCoreUrl(): string {
  if (desktop()) return DEFAULT_CORE_URL;
  const v = import.meta.env.VITE_MOMO_CUBISM_CORE_URL;
  return typeof v === "string" && v.trim() ? v : DEFAULT_CORE_URL;
}

/** 注入 live2dcubismcore.min.js：幂等、30s 超时、失败重置可重试。 */
function ensureCubismCore(): Promise<void> {
  const g = window as unknown as { Live2DCubismCore?: unknown };
  if (g.Live2DCubismCore) return Promise.resolve();
  corePromise ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    const timer = window.setTimeout(() => {
      script.remove();
      corePromise = null;
      reject(new Error("Cubism Core load timed out"));
    }, CORE_TIMEOUT_MS);
    const fail = (why: string) => {
      window.clearTimeout(timer);
      script.remove();
      corePromise = null;
      reject(new Error(why));
    };
    script.addEventListener(
      "load",
      () => {
        if (!g.Live2DCubismCore) {
          fail("Cubism Core loaded but Live2DCubismCore is missing");
          return;
        }
        window.clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    script.addEventListener("error", () => fail("Cubism Core script failed to load"), {
      once: true,
    });
    script.src = cubismCoreUrl();
    script.crossOrigin = "anonymous";
    document.head.appendChild(script);
  });
  return corePromise;
}

/** 读取 :root 上的数值 CSS 变量（解析失败按 fallback）。 */
function readCssNum(name: string, fallback: number): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name);
  const v = Number.parseFloat(raw);
  return Number.isFinite(v) ? v : fallback;
}

type Playback = { status: PreviewPlayback; entry?: MotionPlaybackEntry };

/** Loaded only when the player actually chooses a Cubism character. */
export class CubismActor implements StageActor {
  readonly canvas = document.createElement("canvas");
  private readonly app: Application;
  private released = false;
  private neutralPose: Map<string, number> | null = null;
  private progress: Playback | null = null;
  private blinkAt = 0;
  private bounds!: { x: number; y: number; width: number; height: number };
  // pixi-live2d-display depends on a distinct set of Pixi declaration types.
  private model: any = null;
  catalog!: ResourceCatalog;
  controller!: PerformanceController;

  private constructor(private readonly acting: Acting, private readonly imported: boolean) {
    this.app = new Application({
      view: this.canvas,
      autoStart: false,
      backgroundAlpha: 0,
      antialias: true,
      resolution: window.devicePixelRatio || 1,
      autoDensity: true,
    });
    this.canvas.dataset.renderer = "cubism";
  }

  static async load(meta: AvatarMeta, acting: Acting, signal: AbortSignal): Promise<CubismActor> {
    await ensureCubismCore();
    signal.throwIfAborted();
    const mod = await import("pixi-live2d-display/cubism4");
    mod.config.sound = false;
    wireZipLoader(mod);
    const source = async () => {
      if (meta.id === "builtin") return avatarModelUrl();
      const blob = await getBlob(meta.id);
      if (!blob) throw new Error("Avatar archive missing");
      return makeAvatarSource(mod, blob, meta);
    };
    const input = await source();
    signal.throwIfAborted();
    const actor = new CubismActor(acting, meta.id !== "builtin");
    try {
      const model = await mod.Live2DModel.from(input, { idleMotionGroup: "MomoIdle", ticker: actor.app.ticker });
      actor.model = model;
      actor.app.stage.addChild(model);
      signal.throwIfAborted();
      await actor.configure(model, meta.id);
      signal.throwIfAborted();
      const { x, y, width, height } = model.getLocalBounds();
      actor.bounds = { x, y, width, height };
      return actor;
    } catch (error) {
      actor.release();
      throw error;
    }
  }

  run(active: boolean) {
    if (active) this.app.start();
    else this.app.stop();
  }
  snapshot() { this.app.render(); }
  playback() {
    if (!this.progress) return null;
    return this.progress.entry ? motionPlayback(this.progress.entry) : this.progress.status;
  }
  release() {
    this.released = true;
    this.controller?.cancel();
    // Cubism unsubscribes from the application ticker during destroy.
    // Pixi destroys its ticker plugin *before* the remaining children.
    this.app.stop();
    if (this.model) {
      this.app.stage.removeChild(this.model);
      this.model.destroy({children: true, texture: this.imported, baseTexture: this.imported});
      this.model = null;
    }
    this.app.destroy(false, { children: true });
  }
  stop() {
    this.progress = null;
    this.model?.internalModel?.motionManager.stopAllMotions();
    const core = this.model?.internalModel?.coreModel;
    if (!core) return;
    const parameters = core.getModel().parameters;
    for (let i = 0; i < parameters.count; i++) core.setParameterValueById(parameters.ids[i], this.neutralPose?.get(parameters.ids[i]) ?? parameters.defaultValues[i]);
    core.saveParameters();
  }

  fit({width, height, preview, closeUp}: StageFrame) {
    this.app.renderer.resize(width, height);
    if (!this.model || !this.bounds) return;
    const dialogH = preview ? 0 : readCssNum("--dialog-zone-h", FALLBACK_DIALOG_ZONE_H);
    const availH = Math.max(0, height - dialogH);
    const b = this.bounds;
    if (b.width <= 0 || b.height <= 0 || availH <= 0) return;
    const heightFrac = preview ? MODEL_HEIGHT_FRAC : readCssNum("--model-height-frac", MODEL_HEIGHT_FRAC);
    const closeScale = preview ? 1.8 : readCssNum("--model-close-scale", 1.8);
    const closeAnchor = preview ? .6 : readCssNum("--model-close-anchor", .6);
    const scale = (availH * heightFrac * (closeUp ? closeScale : 1)) / b.height;
    this.model.scale.set(scale);
    this.model.y = availH - (b.y + b.height * (closeUp ? closeAnchor : 1)) * scale;
    const sideReserve = preview ? 0 : readCssNum("--model-side-reserve", 0);
    const cx = (width - sideReserve) * MODEL_CENTER_X_FRAC;
    this.model.x = cx - (b.x + b.width / 2) * scale;
  }

  private async configure(model: any, avatarId: string) {
    const internal = model.internalModel;
    const core = internal.coreModel;
    const params = core.getModel().parameters;
    const ids = new Set<string>(Array.from(params.ids));
    const definitions = (await Promise.all((internal.settings.expressions ?? []).map(async (entry: { Name: string; File: string }) => {
      try {
        const response = await fetch(internal.settings.resolveURL(entry.File));
        if (!response.ok) throw new Error("Expression resource unavailable");
        return parseExpression(entry.Name, await response.json(), ids);
      } catch (error) { console.warn("Expression disabled:", entry.Name, error); return null; }
    }))).filter((x): x is NonNullable<typeof x> => x !== null);
    const motions: RuntimeResource[] = [];
    const groups = internal.settings.motions ?? {};
    // Imported models get a neutral, single-resource idle group; no full random emotion group.
    ensureIdleGroup(groups, internal.motionManager.motionGroups, avatarId === "builtin" ? "motions/Hiyori_m01.motion3.json" : undefined);
    await Promise.all(Object.entries(groups).filter(([g]) => g !== "MomoIdle").flatMap(([group, entries]) =>
      (entries as unknown[]).map(async (_, index) => {
        try {
          const motion = await internal.motionManager.loadMotion(group, index);
          if (!motion) return;
          const fileName = (entries as { File: string }[])[index].File;
          const alias = `${group}/${index}`;
          const existing = motions.find(m => m.name === fileName);
          if (existing) existing.aliases.push(alias);
          else motions.push({ name: fileName, fileName, group, index, aliases: [alias],
            duration: (() => { const d = motion.getDuration() > 0 ? motion.getDuration() : motion.getLoopDuration(); return Number.isFinite(d) && d > 0 && d <= 3600 ? d : undefined; })(),
            parameterIds: (motion._motionData?.curves ?? []).filter((c: any) => c.type === 1).map((c: any) => c.id) });
        }
        catch (error) { console.warn("Motion disabled:", group, index, error); }
      })));
    if (this.released) return;
    // Hiyori's authored neutral arms differ from moc default values. Reset to
    // its verified idle's first frame; imported models keep their own defaults.
    this.neutralPose = null;
    if (avatarId === "builtin") {
      const neutral = motions.find(m => m.name === "motions/Hiyori_m01.motion3.json");
      const data = neutral ? internal.motionManager.motionGroups[neutral.group!][neutral.index!]?._motionData : null;
      if (data) this.neutralPose = new Map(data.curves.filter((c: any) => c.type === 1 && ids.has(c.id)).map((c: any) =>
        [c.id, data.points[data.segments[c.baseSegmentIndex].basePointIndex].value]));
    }
    const mixer = new ParameterMixer();
    const controller = new PerformanceController(definitions, mixer, async (id) => {
      if (this.released) return false;
      const resource = motions.find(m => m.name === id || m.aliases.includes(id));
      if (!resource) return false;
      const playback = this.acting.preview && this.acting.channel === "motions"
        ? this.progress = { status: { phase: "loading", progress: 0 } } as Playback : null;
      try {
        const played = await model.motion(resource.group, resource.index, 3);
        if (playback && playback === this.progress && !this.released) {
          // Keep the entry after the SDK removes it from its queue on completion.
          playback.entry = played ? internal.motionManager.queueManager._motions.at(-1) : undefined;
          playback.status = { phase: played && playback.entry ? "playing" : "failed", progress: 0 };
        }
        return played;
      } catch (error) {
        if (playback === this.progress && playback) playback.status = { phase: "failed", progress: 0 };
        throw error;
      }
    });
    internal.motionManager.expressionManager = undefined;
    internal.eyeBlink = undefined;
    this.controller = controller;
    this.catalog = {
      expressions: definitions.map(d => ({ name: d.name,
        fileName: internal.settings.expressions.find((e: any) => e.Name === d.name).File,
        aliases: [], parameterIds: d.parameters.map((p: { id: string }) => p.id) })),
      motions: motions.sort((a,b) => a.name.localeCompare(b.name)),
    };
    const state = internal.motionManager.state;
    const requestIdle = state.shouldRequestIdleMotion;
    state.shouldRequestIdleMotion = () => !this.acting.preview && requestIdle.call(state);
    const eyes = (internal.settings.getEyeBlinkParameters?.() ?? []).filter((id: string) => ids.has(id));
    const eyeIds: string[] = eyes.length ? eyes : ["ParamEyeLOpen", "ParamEyeROpen"].filter((id) => ids.has(id));
    // An authored eye animation owns its parameters. Only blink the other eyes.
    const eyesByMotion = new Map<string, string[]>();
    for (const motion of motions) {
      const freeEyes = eyeIds.filter(id => !motion.parameterIds.includes(id));
      for (const alias of motion.aliases) eyesByMotion.set(alias, freeEyes);
    }
    const mouthId = ids.has("ParamMouthOpenY") ? "ParamMouthOpenY" : undefined;
    this.blinkAt = performance.now() + 3000;
    internal.on("beforeModelUpdate", () => {
      if (this.released) return;
      const now = performance.now();
      const elapsed = now - this.blinkAt;
      let blink = 1;
      if (elapsed >= 0 && elapsed <= 180) blink = Math.abs(elapsed - 90) / 90;
      else if (elapsed > 180) this.blinkAt = now + 2800 + Math.random() * 2500;
      const raw = this.acting.preview && this.acting.mode === "raw";
      if (!(raw && this.acting.channel === "motions")) {
        const blinkEyes = raw ? [] : eyesByMotion.get(`${state.currentGroup}/${state.currentIndex}`) ?? eyeIds;
        const mouth = this.acting.preview ? { value: 0, weight: 0 } : this.acting.speech.sample(now);
        mixer.apply(core, now, { eyes: blinkEyes, blink, mouthId,
          mouth: mouth.value, mouthWeight: mouth.weight });
      }
      clampModelParameters(params);
    });
  }

}
/** 模型 url：默认 vendored Hiyori；VITE_MOMO_AVATAR_URL 可覆盖。 */
function avatarModelUrl(): string {
  const v = import.meta.env.VITE_MOMO_AVATAR_URL;
  return typeof v === "string" && v.trim() ? v : DEFAULT_AVATAR_URL;
}
