import type { BrowserWindow, Input, Rectangle } from "electron";
import type { WindowState } from "../contracts.ts";
type ModeWindow = Pick<
  BrowserWindow,
  | "getBounds"
  | "getContentBounds"
  | "setContentBounds"
  | "getMinimumSize"
  | "setBounds"
  | "setMinimumSize"
  | "setAlwaysOnTop"
  | "setVisibleOnAllWorkspaces"
  | "setIgnoreMouseEvents"
  | "setBackgroundColor"
  | "setWindowButtonVisibility"
  | "setResizable"
  | "setHasShadow"
  | "isFullScreen"
  | "setFullScreen"
  | "isMaximized"
  | "show"
  | "focus"
  | "isMinimized"
  | "restore"
>;
export class WindowModeController {
  private state: Omit<WindowState, "fullscreen"> = {
    mode: "chat",
    clickThrough: false,
  };
  private regions: Rectangle[] = [];
  private regionsAt = 0;
  private ignored = false;
  private gameOverlay = false;
  private pointerTimer: ReturnType<typeof setInterval> | undefined;
  private dragOrigin:
    | { point: { x: number; y: number }; bounds: Rectangle }
    | undefined;
  private chatBounds: Rectangle | undefined;
  private fullscreenEvent?: boolean;
  private beforeFullscreen?: Rectangle;
  constructor(
    private window: ModeWindow,
    private workArea: () => Rectangle,
    private changed: (state: WindowState) => void,
    private cursor?: () => { x: number; y: number },
    private now: () => number = Date.now,
  ) {}
  private get fullscreen() {
    return this.fullscreenEvent ?? this.window.isFullScreen();
  }
  getState(): WindowState {
    return { ...this.state, fullscreen: this.fullscreen };
  }
  fullscreenChanged(full: boolean) {
    // On Windows Electron implements fullscreen for transparent windows by
    // resizing them. The native events fire but isFullScreen() stays false.
    this.fullscreenEvent = full;
    if (!full && this.beforeFullscreen) {
      const saved = this.beforeFullscreen;
      this.beforeFullscreen = undefined;
      this.restoreContentSize(saved);
    }
    this.changed(this.getState());
  }
  private restoreContentSize(saved: Rectangle) {
    const actual = this.window.getContentBounds();
    const dx = actual.width - saved.width,
      dy = actual.height - saved.height;
    // Fractional scaling can round both edges outwards. Never undo a real
    // resize or a move to another display when leaving fullscreen.
    if (
      actual.x !== saved.x ||
      actual.y !== saved.y ||
      Math.abs(dx) > 2 ||
      Math.abs(dy) > 2 ||
      (dx <= 0 && dy <= 0)
    )
      return;
    const [minWidth, minHeight] = this.window.getMinimumSize();
    // At the minimum, even an exact DIP request can round up. Allow one
    // content correction before restoring the normal size constraints.
    const relax = saved.width <= minWidth + 1 || saved.height <= minHeight + 1;
    if (relax)
      this.window.setMinimumSize(
        Math.max(1, minWidth - 2),
        Math.max(1, minHeight - 2),
      );
    try {
      this.window.setContentBounds(saved);
      const measured = this.window.getContentBounds();
      if (measured.width > saved.width || measured.height > saved.height) {
        this.window.setContentBounds({
          ...saved,
          width: saved.width - Number(measured.width > saved.width),
          height: saved.height - Number(measured.height > saved.height),
        });
      }
    } finally {
      if (relax) this.window.setMinimumSize(minWidth, minHeight);
    }
  }
  toggleFullscreen(
    input: Pick<
      Input,
      | "type"
      | "key"
      | "isAutoRepeat"
      | "isComposing"
      | "alt"
      | "control"
      | "shift"
      | "meta"
    >,
  ): boolean {
    if (
      this.state.mode !== "chat" ||
      input.type !== "keyDown" ||
      input.key !== "F11" ||
      input.isComposing ||
      input.alt ||
      input.control ||
      input.shift ||
      input.meta
    )
      return false;
    if (!input.isAutoRepeat) {
      const enter = !this.fullscreen;
      if (enter && !this.window.isMaximized())
        this.beforeFullscreen = this.window.getContentBounds();
      this.window.setFullScreen(enter);
    }
    return true;
  }
  setMode(mode: unknown): WindowState {
    if (mode !== "chat" && mode !== "pet") throw Error("Invalid window mode");
    if (mode === this.state.mode) {
      if (mode === "chat" && !this.fullscreen && !this.window.isMaximized())
        this.fitChat(this.window.getBounds());
      return this.getState();
    }
    if (mode === "pet" && (this.fullscreen || this.window.isMaximized()))
      throw Error("Exit fullscreen or maximized mode before desktop mode");
    this.stopTracking();
    this.dragOrigin = undefined;
    this.applyIgnore(false, true);
    this.state = { mode, clickThrough: false };
    const pet = mode === "pet";
    if (pet) this.chatBounds = this.window.getBounds();
    const area = this.workArea();
    this.window.setMinimumSize(
      Math.min(pet ? 320 : 960, area.width),
      Math.min(pet ? 440 : 540, area.height),
    );
    this.window.setResizable(!pet);
    this.gameOverlay = false;
    this.window.setAlwaysOnTop(pet);
    this.window.setHasShadow(!pet);
    if (process.platform === "darwin") {
      this.window.setVisibleOnAllWorkspaces(pet, { visibleOnFullScreen: pet });
      this.window.setWindowButtonVisibility(!pet);
    }
    this.window.setBackgroundColor(pet ? "#00000000" : "#18151f");
    if (pet) {
      const a = this.workArea();
      const width = Math.min(360, a.width),
        height = Math.min(520, a.height);
      this.window.setBounds({
        x: a.x + Math.max(0, a.width - width - 16),
        y: a.y + Math.max(0, a.height - height - 16),
        width,
        height,
      });
    } else this.fitChat(this.chatBounds ?? this.window.getBounds());
    this.changed(this.getState());
    return this.getState();
  }
  setGameOverlay(enabled: unknown): void {
    if (typeof enabled !== "boolean") throw Error("Invalid game overlay state");
    if (
      process.platform !== "darwin" ||
      this.state.mode !== "pet" ||
      enabled === this.gameOverlay
    )
      return;
    // GLFW fullscreen uses the macOS status level. Keep the pet directly above it
    // for gameplay, then return to the ordinary floating level.
    if (enabled) this.window.setAlwaysOnTop(true, "status", 1);
    else this.window.setAlwaysOnTop(true, "floating");
    this.gameOverlay = enabled;
  }
  /** Add a utility column beside the avatar, preserving its size and screen position. */
  setPanel(open: unknown): WindowState {
    if (typeof open !== "boolean") throw Error("Invalid panel state");
    if (this.state.mode !== "pet") return this.getState();
    if (open === Boolean(this.state.panel)) return this.getState();
    this.dragOrigin = undefined;
    const bounds = this.window.getBounds(),
      area = this.workArea();
    const petWidth = this.state.panel?.petWidth ?? bounds.width;
    const width = open ? Math.min(292, Math.max(0, area.width - petWidth)) : 0;
    const avatarX = bounds.x + (this.state.panel?.width ?? 0);
    this.window.setBounds({
      ...bounds,
      width: petWidth + width,
      x: Math.max(
        area.x,
        Math.min(avatarX - width, area.x + area.width - petWidth - width),
      ),
    });
    if (open) this.state.panel = { width, petWidth };
    else delete this.state.panel;
    // Geometry changed: fail open until the renderer renews protected regions.
    this.regions = [];
    this.refreshPointer();
    this.changed(this.getState());
    return this.getState();
  }
  setClickThrough(value: unknown): WindowState {
    if (typeof value !== "boolean" || (value && this.state.mode !== "pet"))
      throw Error("Invalid click-through state");
    this.state.clickThrough = value;
    this.dragOrigin = undefined;
    this.stopTracking();
    this.refreshPointer();
    if (value && this.cursor) {
      this.pointerTimer = setInterval(() => this.refreshPointer(), 16);
      this.pointerTimer.unref?.();
    }
    this.changed(this.getState());
    return this.getState();
  }
  dragPet(request: unknown): void {
    if (!request || typeof request !== "object")
      throw Error("Invalid drag request");
    const { phase, point: origin } = request as {
      phase?: unknown;
      point?: { x: number; y: number };
    };
    if (phase !== "start" && phase !== "move" && phase !== "end")
      throw Error("Invalid drag phase");
    if (phase === "end") {
      this.dragOrigin = undefined;
      return;
    }
    if (this.state.mode !== "pet" || this.state.clickThrough || !this.cursor)
      return;
    if (origin && (!Number.isFinite(origin.x) || !Number.isFinite(origin.y)))
      throw Error("Invalid drag point");
    const point = origin ?? this.cursor();
    if (phase === "start") {
      const bounds = this.window.getBounds();
      if (
        origin &&
        (!Number.isFinite(origin.x) ||
          !Number.isFinite(origin.y) ||
          origin.x < bounds.x ||
          origin.x > bounds.x + bounds.width ||
          origin.y < bounds.y ||
          origin.y > bounds.y + bounds.height)
      )
        throw Error("Invalid drag origin");
      this.dragOrigin = { point: origin ?? point, bounds };
      return;
    }
    if (!this.dragOrigin) return;
    const { point: start, bounds } = this.dragOrigin,
      area = this.workArea();
    this.window.setBounds({
      ...bounds,
      x: Math.max(
        area.x,
        Math.min(
          area.x + area.width - bounds.width,
          bounds.x + point.x - start.x,
        ),
      ),
      y: Math.max(
        area.y,
        Math.min(
          area.y + area.height - bounds.height,
          bounds.y + point.y - start.y,
        ),
      ),
    });
  }
  /** Renderer reports normalized interactive rectangles, never arbitrary native input. */
  setInteractiveRegions(value: unknown): void {
    if (!Array.isArray(value) || value.length > 64)
      throw Error("Invalid hit regions");
    const valid = value.every(
      (r) =>
        r &&
        [r.x, r.y, r.width, r.height].every(
          (n) =>
            typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1,
        ) &&
        r.x + r.width <= 1.001 &&
        r.y + r.height <= 1.001,
    );
    if (!valid) throw Error("Invalid hit regions");
    this.regions = value.map((r) => ({
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
    }));
    this.regionsAt = this.now();
    this.refreshPointer();
  }
  refreshPointer(): void {
    // Fail open on a stalled renderer or missing geometry: controls must recover.
    if (
      !this.state.clickThrough ||
      this.state.mode !== "pet" ||
      !this.cursor ||
      !this.regions.length ||
      this.now() - this.regionsAt > 1000
    ) {
      this.applyIgnore(false);
      return;
    }
    const bounds = this.window.getBounds(),
      point = this.cursor();
    const x = (point.x - bounds.x) / bounds.width,
      y = (point.y - bounds.y) / bounds.height;
    const interactive = this.regions.some(
      (r) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height,
    );
    this.applyIgnore(!interactive);
  }
  private applyIgnore(value: boolean, force = false): void {
    if (!force && value === this.ignored) return;
    this.ignored = value;
    this.window.setIgnoreMouseEvents(value, { forward: true });
  }
  private stopTracking(): void {
    clearInterval(this.pointerTimer);
    this.pointerTimer = undefined;
  }
  dispose(): void {
    this.stopTracking();
  }
  private fitChat(bounds: Rectangle) {
    const area = this.workArea();
    const width = Math.min(bounds.width, area.width);
    const height = Math.min(bounds.height, area.height);
    this.window.setMinimumSize(
      Math.min(960, area.width),
      Math.min(540, area.height),
    );
    this.window.setBounds({
      x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
      y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
      width,
      height,
    });
  }
  recover() {
    if (this.window.isMinimized()) this.window.restore();
    this.setMode("chat");
    this.setClickThrough(false);
    this.window.show();
    this.window.focus();
  }
}
