import { getAvatarId } from "../lib/store";
import { DEFAULT_AVATAR, isPortrait, type PortraitId } from "../portraits/cast";
import { fullShot } from "../portraits/framing";
import { PortraitActor } from "../portraits/portraitActor";
import type { SceneEvent } from "./actor";
import type { PerformanceCue, PresentationSnapshot } from "./performanceTypes";
import { SpeechMouth } from "./speechMouth";

export interface StageDisplay {
  id: PortraitId | "";
  loading: boolean;
  failed: PortraitId | null;
}

/** One persistent actor. Keep the previous frame until its replacement is decoded.
 * A fallback never changes the player's saved selection. */
export class AvatarStage {
  private actor: PortraitActor | null = null;
  private display: StageDisplay = { id: "", loading: true, failed: null };
  private readonly observers = new Set<() => void>();
  // Revision identifies the active performance controller. K1 and K2 share it.
  private epoch = 0;
  private loading?: { id: PortraitId; abort: AbortController; ready: Promise<void> };
  private host: HTMLElement | null = null;
  private viewport?: ResizeObserver;
  private chatVisible = false;
  private interactive = false;
  private closeUp = true;
  private readonly events = new Set<SceneEvent>();
  private readonly speech = new SpeechMouth();

  getDisplay = () => this.display;
  observeDisplay = (notify: () => void) => {
    this.observers.add(notify);
    return () => { this.observers.delete(notify); };
  };
  private publishDisplay(failed: PortraitId | null = null) {
    const id = this.actor?.id ?? "";
    const loading = !!this.loading;
    if (this.display.id === id && this.display.loading === loading && this.display.failed === failed) return;
    this.display = { id, loading, failed };
    for (const notify of this.observers) notify();
  }

  private fit = () => {
    const host = this.host;
    if (!host || !host.clientHeight || !host.clientWidth) return;
    const height = host.clientHeight;
    host.closest<HTMLElement>(".app-stage")?.style.setProperty("--shot-center", String(fullShot(height).center));
    this.actor?.fit({
      width: host.clientWidth, height, closeUp: this.closeUp,
      pet: document.documentElement.classList.contains("desktop-pet"),
    });
  };

  private show = () => {
    if (!this.actor) return;
    const {canvas} = this.actor;
    canvas.style.opacity = this.chatVisible ? "1" : "0";
    canvas.style.pointerEvents = this.chatVisible && this.interactive ? "auto" : "none";
    this.actor.run(this.chatVisible && !document.hidden);
  };

  setChatHost(host: HTMLElement) {
    this.host = host;
    this.viewport?.disconnect();
    this.viewport ??= new ResizeObserver(this.fit);
    this.viewport.observe(host);
    document.addEventListener("visibilitychange", this.show);
    this.attach();
  }
  private attach() {
    if (!this.host || !this.actor) return;
    const {canvas} = this.actor;
    if (canvas.parentElement !== this.host) this.host.appendChild(canvas);
    this.fit();
    this.show();
  }
  setChatVisible(visible: boolean, interactive = visible) {
    this.chatVisible = visible;
    this.interactive = interactive;
    this.show();
  }
  setCloseUp(value: boolean) {
    this.closeUp = value;
    this.fit();
  }
  getCloseUp() { return this.closeUp; }
  renderForSnapshot() { this.actor?.snapshot(); }
  setMouthOpen(value: number, active = value > 0) {
    this.speech.set(value, active, performance.now());
    this.actor?.voiceChanged();
  }
  setScene(event: SceneEvent, active: boolean) {
    if (this.events.has(event) === active) return;
    if (active) this.events.add(event);
    else this.events.delete(event);
    this.actor?.setScene(event, active);
  }

  loadAvatar(id: PortraitId = getAvatarId()): Promise<void> {
    if (!this.host) return Promise.resolve();
    if (!isPortrait(id)) return Promise.reject(new Error("Unknown portrait"));
    if (this.loading?.id === id) return this.loading.ready;
    this.loading?.abort.abort();
    this.loading = undefined;
    if (this.actor?.id === id) {
      this.publishDisplay();
      return Promise.resolve();
    }
    const abort = new AbortController();
    const ready = this.loadCostume(id, abort.signal).finally(() => {
      if (this.loading?.abort !== abort) return;
      this.loading = undefined;
      this.publishDisplay(this.actor?.id === id ? null : id);
    });
    this.loading = { id, abort, ready };
    this.publishDisplay();
    return ready;
  }

  private async loadCostume(id: PortraitId, signal: AbortSignal) {
    if (this.actor) {
      try {
        await this.actor.dress(id, signal);
      } catch (error) {
        if (!signal.aborted) console.warn("Portrait unavailable", error);
      }
      return;
    }
    let next: PortraitActor;
    try {
      next = await PortraitActor.load(id, this.speech, signal);
    } catch (error) {
      if (signal.aborted) return;
      console.warn("Portrait unavailable", error);
      const fallback = id === DEFAULT_AVATAR ? "momo-k2" : DEFAULT_AVATAR;
      try {
        next = await PortraitActor.load(fallback, this.speech, signal);
      } catch (failure) {
        if (!signal.aborted) throw failure;
        return;
      }
    }
    if (signal.aborted) { next.release(); return; }
    const { canvas } = next;
    canvas.className = "portrait-canvas";
    canvas.setAttribute("aria-hidden", "true");
    Object.assign(canvas.style, { position: "absolute", inset: 0, width: "100%", height: "100%" });
    canvas.onclick = event => {
      if (this.interactive && this.chatVisible) next.tap(event.offsetX, event.offsetY);
    };
    this.epoch++;
    this.actor = next;
    for (const event of this.events) next.setScene(event, true);
    this.attach();
  }

  private dropActor() {
    if (!this.actor) return;
    this.actor.canvas.onclick = null;
    this.actor.canvas.remove();
    this.actor.release();
    this.actor = null;
  }

  getPresentation(): PresentationSnapshot | null {
    if (!this.actor) return null;
    return { avatarId: this.actor.id, revision: String(this.epoch), expressionState: this.actor.visibleExpression() };
  }
  beginPerformance(turnId: string) { this.actor?.controller.beginTurn(turnId); }
  beginSentence(turnId: string, holdMs: number, cues: PerformanceCue[]) { this.actor?.beginSentence(turnId, holdMs, cues); }
  pausePerformance(paused: boolean) { this.actor?.controller.pauseBeats(paused); }
  endPerformance(turnId: string) { this.actor?.controller.endTurn(turnId); }
  applyCue(cue: PerformanceCue, turnId: string, revision: string) {
    if (!this.actor || String(this.epoch) !== revision) {
      this.actor?.controller.record(cue.id, "stale-model");
      return;
    }
    if ("expression" in cue || cue.motion) this.actor.controller.apply(cue, turnId);
  }
  getPerformanceTrace() { return this.actor?.controller.trace ?? []; }
  cancelPerformance() {
    this.actor?.controller.cancel();
    this.speech.clear();
  }
  dispose() {
    this.loading?.abort.abort();
    this.loading = undefined;
    this.epoch++;
    this.cancelPerformance();
    this.dropActor();
    this.viewport?.disconnect();
    this.host = null;
    this.events.clear();
    this.display = { id: "", loading: true, failed: null };
    document.removeEventListener("visibilitychange", this.show);
  }
}

let stage: AvatarStage | undefined;
export const getStage = () => stage ??= new AvatarStage();
if (import.meta.hot) import.meta.hot.dispose(() => stage?.dispose());
