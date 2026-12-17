import type { RuntimeBridge, RuntimeInfo } from "../contracts/runtime";
export type RuntimeConnection = RuntimeInfo;
export interface WindowState {
  mode: "chat" | "pet";
  clickThrough: boolean;
  fullscreen: boolean;
  panel?: { width: number; petWidth: number };
}
export type DesktopPermissionKind = "screen" | "input";
export interface PermissionGuideCopy {
  title: string;
  instructions: string;
  dragLabel: string;
  doneLabel: string;
  grantedLabel: string;
  closeLabel: string;
  openSettingsLabel?: string;
  revealLabel?: string;
}
export interface DesktopBridge extends RuntimeBridge {
  quit(): Promise<void>;
  chooseMinecraftInstance(): Promise<string | null>;
  requestSystemPermission(kind: DesktopPermissionKind): Promise<void>;
  openPermissionGuide(
    kind: DesktopPermissionKind,
    copy: PermissionGuideCopy,
  ): Promise<void>;
  closePermissionGuide(): Promise<void>;
  setPermissionGuideGranted(granted: boolean): Promise<void>;
  onPermissionGuideClosed(callback: () => void): () => void;
  setGameOverlay(enabled: boolean): Promise<void>;
  setPetPanel(open: boolean): Promise<WindowState>;
  dragPetWindow(
    phase: "start" | "move" | "end",
    point?: { x: number; y: number },
  ): Promise<void>;
  setPetHitRegions(
    regions: { x: number; y: number; width: number; height: number }[],
  ): Promise<void>;
  getWindowState(): Promise<WindowState>;
  setWindowMode(mode: "chat" | "pet"): Promise<WindowState>;
  setPetClickThrough(enabled: boolean): Promise<WindowState>;
  onWindowStateChanged(callback: (state: WindowState) => void): () => void;
  getRuntime(): Promise<RuntimeConnection>;
}

// Inlined by tsc so the sandboxed preload never has to load a local module.
export const enum DesktopChannel {
  Quit = "momo:quit",
  ChooseMinecraftInstance = "momo:choose-minecraft-instance",
  RequestSystemPermission = "momo:request-system-permission",
  OpenPermissionGuide = "momo:open-permission-guide",
  ClosePermissionGuide = "momo:close-permission-guide",
  SetPermissionGuideGranted = "momo:set-permission-guide-granted",
  PermissionGuideClosed = "momo:permission-guide-closed",
  PermissionGuideInit = "momo:permission-guide:init",
  PermissionGuideDrag = "momo:permission-guide:drag",
  PermissionGuideReveal = "momo:permission-guide:reveal",
  PermissionGuideDismiss = "momo:permission-guide:close",
  SetGameOverlay = "momo:set-game-overlay",
  SetPetPanel = "momo:set-pet-panel",
  DragPetWindow = "momo:drag-pet-window",
  SetPetHitRegions = "momo:set-pet-hit-regions",
  GetWindowState = "momo:get-window-state",
  SetWindowMode = "momo:set-window-mode",
  SetPetClickThrough = "momo:set-pet-click-through",
  WindowState = "momo:window-state",
  GetRuntime = "momo:get-runtime",
  RuntimePort = "momo:runtime-port",
}

type Method<K extends keyof DesktopBridge> = DesktopBridge[K];

export interface DesktopRequests {
  [DesktopChannel.Quit]: Method<"quit">;
  [DesktopChannel.ChooseMinecraftInstance]: Method<"chooseMinecraftInstance">;
  [DesktopChannel.RequestSystemPermission]: Method<"requestSystemPermission">;
  [DesktopChannel.OpenPermissionGuide]: Method<"openPermissionGuide">;
  [DesktopChannel.ClosePermissionGuide]: Method<"closePermissionGuide">;
  [DesktopChannel.SetPermissionGuideGranted]: Method<"setPermissionGuideGranted">;
  [DesktopChannel.SetGameOverlay]: Method<"setGameOverlay">;
  [DesktopChannel.SetPetPanel]: Method<"setPetPanel">;
  [DesktopChannel.DragPetWindow]: (request: {
    phase: Parameters<Method<"dragPetWindow">>[0];
    point?: Parameters<Method<"dragPetWindow">>[1];
  }) => Promise<void>;
  [DesktopChannel.SetPetHitRegions]: Method<"setPetHitRegions">;
  [DesktopChannel.GetWindowState]: Method<"getWindowState">;
  [DesktopChannel.SetWindowMode]: Method<"setWindowMode">;
  [DesktopChannel.SetPetClickThrough]: Method<"setPetClickThrough">;
  [DesktopChannel.GetRuntime]: Method<"getRuntime">;
}

export interface PermissionGuideView {
  copy: PermissionGuideCopy;
  canDrag: boolean;
  icon?: string;
  arrow: "up" | "down" | "left" | "right";
}
