import { fullShot } from "../portraits/framing";
import { getAvatarId, getAvatars, getSettings } from "../lib/store";
import { localizedResource } from "../portraits/labels";
import { currentLang, resolveChatLang } from "../i18n";
import { DEFAULT_AVATAR, isPortrait } from "../portraits/cast";
import { PortraitActor } from "../portraits/portraitActor";
import type { Acting, PreviewMode, SceneEvent, StageActor } from "./actor";
import { reconcileResources } from "./controlCatalog";
import type { PerformanceCue, PresentationSnapshot } from "./performanceTypes";
import type { PreviewPlayback } from "./previewPlayback";
import { SpeechMouth } from "./speechMouth";

async function loadActor(id: string, acting: Acting, signal: AbortSignal): Promise<StageActor> {
  if (isPortrait(id)) return PortraitActor.load(id, acting, signal);
  const meta = getAvatars().find(item => item.id === id);
  if (!meta) throw new Error("Avatar not installed");
  const { CubismActor } = await import("./cubism");
  return CubismActor.load(meta, acting, signal);
}

/** One visible actor. Moving it into a preview never changes the saved selection.
 * Keep the previous frame until its replacement is decoded, including on failure. */
export class AvatarStage implements Acting {
  private actor: StageActor | null = null;
  private actualId = "";
  // Resource previews borrow the actor. They must not change the library's active badge.
  private display = { id: "", loading: true };
  private readonly observers = new Set<() => void>();
  getDisplay = () => this.display;
  observeDisplay = (notify: () => void) => {
    this.observers.add(notify);
    return () => { this.observers.delete(notify); };
  };
  private publishDisplay() {
    const loading = !!this.loading;
    if (this.preview || (this.display.id === this.actualId && this.display.loading === loading)) return;
    this.display = { id: this.actualId, loading };
    for (const notify of this.observers) notify();
  }
  private epoch = 0;
  private loading?: { id: string; abort: AbortController; ready: Promise<void> };
  private chatHost: HTMLElement | null = null;
  private previewHost: HTMLElement | null = null;
  private previewId: string | null = null;
  private previewLease = 0;
  private viewport?: ResizeObserver;
  private chatVisible = false;
  private interactive = false;
  private chatCloseUp = true;
  private previewCloseUp = true;
  private previewMode: PreviewMode = "raw";
  private expressionStarted?: number;
  private previewChannel: Acting["channel"] = null;
  private tapTimer?: ReturnType<typeof setTimeout>;
  private readonly events = new Set<SceneEvent>();
  readonly speech = new SpeechMouth();
  get preview() { return this.previewHost !== null; }
  get mode() { return this.previewMode; }
  get channel() { return this.previewChannel; }
  private get host() { return this.previewHost ?? this.chatHost; }

  private fit = () => {
    const host = this.host;
    if (!host || !host.clientHeight || !host.clientWidth) return;
    const height = host.clientHeight;
    if (!this.preview && this.actor?.canvas.dataset.renderer === "portrait") {
      host.closest<HTMLElement>(".app-stage")?.style.setProperty("--shot-center", String(fullShot(height).center));
    }
    this.actor?.fit({
      width: host.clientWidth, height, closeUp: this.getCloseUp(),
      preview: this.preview, pet: !this.preview && document.documentElement.classList.contains("desktop-pet"),
    });
  };

  private show() {
    if (!this.actor) return;
    const drawing = this.preview || this.chatVisible;
    const {canvas} = this.actor;
    canvas.style.opacity = drawing ? "1" : "0";
    canvas.style.pointerEvents = this.chatVisible && this.interactive && !this.preview ? "auto" : "none";
    this.actor.run(drawing && !document.hidden);
  }
  private readonly visibility = () => this.show();
  setChatHost(host: HTMLElement) {
    this.chatHost = host;
    if (!this.preview) this.attach();
    document.addEventListener("visibilitychange", this.visibility);
  }
  private attach() {
    this.viewport?.disconnect();
    if (!this.host) return;
    this.viewport ??= new ResizeObserver(this.fit);
    this.viewport.observe(this.host);
    if (this.actor) {
      const canvas = this.actor.canvas;
      if (canvas.parentElement !== this.host) this.host.appendChild(canvas);
      this.fit();
      this.show();
    }
  }

  setChatVisible(visible: boolean, interactive = visible) {
    this.chatVisible = visible;
    this.interactive = interactive;
    this.show();
  }
  setCloseUp(value: boolean) {
    if (this.preview) this.previewCloseUp = value;
    else this.chatCloseUp = value;
    this.fit();
  }
  getCloseUp() { return this.preview ? this.previewCloseUp : this.chatCloseUp; }
  renderForSnapshot() { this.actor?.snapshot(); }
  setMouthOpen(value: number, active = value > 0) {
    this.speech.set(value, active, performance.now());
    this.actor?.voiceChanged?.();
  }

  setScene(event: SceneEvent, active: boolean) {
    if (this.events.has(event) === active) return;
    if (active) this.events.add(event);
    else this.events.delete(event);
    this.actor?.setScene?.(event, active);
  }

  loadAvatar(id = this.previewId ?? getAvatarId()): Promise<void> {
    if (!this.host) return Promise.resolve();
    if (this.loading?.id === id) return this.loading.ready;
    if (!this.loading && this.actualId === id) {
      this.publishDisplay();
      return Promise.resolve();
    }
    this.loading?.abort.abort();
    this.loading = undefined;
    this.epoch++;
    this.cancelPerformance();
    if (this.actualId === id) {
      this.publishDisplay();
      return Promise.resolve();
    }
    const abort = new AbortController();
    const ready = this.replaceActor(id, abort.signal).finally(() => {
      if (this.loading?.abort === abort) {
        this.loading = undefined;
        this.publishDisplay();
      }
    });
    this.loading = { id, abort, ready };
    this.publishDisplay();
    return ready;
  }

  private async replaceActor(id: string, signal: AbortSignal) {
    let next: StageActor;
    try {
      next = await loadActor(id, this, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (this.preview) {
        console.warn("Preview unavailable", error);
        throw error;
      }
      // Keep chat usable if the archive, one plate or the WebGL context fails.
      // Never silently change the player's saved choice.
      console.warn("Using fallback avatar", error);
      const fallback = id === DEFAULT_AVATAR ? "momo-k2" : DEFAULT_AVATAR;
      if (this.actualId === fallback) return;
      next = await loadActor(fallback, this, signal);
      id = fallback;
    }
    if (signal.aborted) { next.release(); return; }
    const { canvas } = next;
    canvas.className = "live2d-canvas";
    canvas.dataset.avatar = id;
    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, { position: "absolute", inset: 0, width: "100%", height: "100%" });
    canvas.onclick = event => this.tap(event);
    this.dropActor();
    this.actor = next;
    this.actualId = id;
    for (const event of this.events) next.setScene?.(event, true);
    this.attach();
  }

  private dropActor() {
    if (!this.actor) return;
    this.actor.canvas.onclick = null;
    this.actor.canvas.remove();
    this.actor.release();
    this.actor = null;
    this.actualId = "";
  }

  openResourcePreview(host: HTMLElement, id: string) {
    const lease = ++this.previewLease;
    this.previewHost = host;
    this.previewId = id;
    this.previewMode = "raw";
    this.previewCloseUp = true;
    this.resetResourcePreview();
    this.attach();
    const ready = this.loadAvatar(id).then(() => {
      if (lease !== this.previewLease) return;
      if (this.actualId !== id) throw new Error("Preview model unavailable");
      this.actor?.controller.beginPreview();
      this.fit();
    });
    return { ready, release: () => {
      if (lease !== this.previewLease) return;
      this.previewLease++;
      this.endPreview();
      this.previewHost = null;
      this.previewId = null;
      this.attach();
      void this.loadAvatar().catch(error => console.warn("Restore avatar:", error));
    } };
  }

  getPresentation(includeDisabled = false): PresentationSnapshot | null {
    if (!this.actor || this.loading) return null;
    const { catalog, controller } = this.actor;
    const resources = getAvatars().find((a) => a.id === this.actualId)?.resources;
    const merged = reconcileResources(catalog, resources);
    const lang = this.preview ? currentLang() : resolveChatLang(getSettings().general);
    const entries = (kind: "expressions" | "motions") => merged[kind]
      .filter(r => includeDisabled || r.enabled !== false)
      .map(r => localizedResource(this.actualId, r, lang))
      .map(r => ({ name: r.name, desc: r.desc, label: r.label, context: r.context,
        ...(kind === "motions" ? { duration: catalog.motions.find(m => m.name === r.name)?.duration } : {}) }));
    const expressions = entries("expressions");
    const state = this.actor.visibleExpression?.() ?? controller.state;
    return { avatarId: this.actualId, revision: String(this.epoch), expressions, motions: entries("motions"),
      expressionState: expressions.some((e) => e.name === state.name) ? { ...state } : { name: null, intensity: 0 } };
  }
  getResourceCatalog() { return this.actor?.catalog ?? null; }
  setPreviewMode(mode: "raw" | "composed"): void { this.previewMode = mode; }
  beginPerformance(turnId: string): void { this.actor?.controller.beginTurn(turnId); }
  endPerformance(turnId: string): void { this.actor?.controller.endTurn(turnId); }
  applyCue(cue: PerformanceCue, turnId: string, revision: string): void {
    const snapshot = this.getPresentation();
    if (!snapshot || snapshot.revision !== revision) { this.actor?.controller.record(cue.id, "stale-model"); return; }
    const next = { ...cue };
    if (next.expression && !snapshot.expressions.some((e) => e.name === next.expression!.name)) { this.actor?.controller.record(cue.id, "expression-unavailable"); delete next.expression; }
    if (next.motion && !snapshot.motions.some((m) => m.name === next.motion)) { this.actor?.controller.record(cue.id, "motion-unavailable"); delete next.motion; }
    if (!("expression" in next) && !next.motion) return;
    this.actor?.controller.apply(next, turnId);
  }

  previewExpression(name: string | null) {
    clearTimeout(this.tapTimer);
    if (this.preview) {
      this.expressionStarted = name ? performance.now() : undefined;
      this.previewChannel = "expressions";
      this.actor?.stop();
    }
    this.actor?.controller.previewExpression(name);
  }
  previewMotion(id: string) {
    clearTimeout(this.tapTimer);
    if (this.preview) {
      this.expressionStarted = undefined;
      this.previewChannel = "motions";
      if (this.previewMode === "raw") {
        this.actor?.controller.previewExpression(null);
        this.actor?.stop();
      }
    }
    this.actor?.controller.previewMotion(id);
  }
  resetResourcePreview() {
    this.endPreview();
    if (this.preview) this.actor?.controller.beginPreview();
  }
  endPreview() {
    this.expressionStarted = undefined;
    this.previewChannel = null;
    this.actor?.controller.endPreview();
    this.actor?.stop();
  }
  getPreviewPlayback(): PreviewPlayback | null {
    const rendered = this.actor?.playback();
    if (rendered) return rendered;
    if (this.expressionStarted !== undefined) {
      const progress = Math.min(1, Math.max(0, (performance.now() - this.expressionStarted) / 250));
      return { phase: progress === 1 ? "finished" : "playing", progress };
    }
    return null;
  }
  getPerformanceTrace() { return this.actor?.controller.trace ?? []; }
  cancelPerformance() {
    clearTimeout(this.tapTimer);
    this.expressionStarted = undefined;
    this.previewChannel = null;
    this.actor?.controller.cancel();
    this.actor?.stop();
    this.speech.clear();
  }
  private tap(event: MouseEvent) {
    const actor = this.actor;
    if (!actor || this.preview || !this.interactive) return;
    if (actor.tap) return actor.tap(event.offsetX, event.offsetY);
    const motion = actor.catalog.motions.find(m => m.aliases.includes("TapBody/0"));
    if (!motion) return;
    this.previewMotion(motion.name);
    this.tapTimer = setTimeout(() => this.endPreview(), 1200);
  }
  dispose() {
    this.loading?.abort.abort();
    this.loading = undefined;
    this.previewLease++;
    this.epoch++;
    this.cancelPerformance();
    this.dropActor();
    this.viewport?.disconnect();
    this.previewHost = this.chatHost = this.previewId = null;
    this.events.clear();
    this.display = { id: "", loading: true };
    document.removeEventListener("visibilitychange", this.visibility);
  }
}

let stage: AvatarStage | undefined;
export const getStage = () => stage ??= new AvatarStage();
if (import.meta.hot) import.meta.hot.dispose(() => stage?.dispose());
