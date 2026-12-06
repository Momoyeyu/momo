import { contextBridge, ipcRenderer } from "electron";
import {
  DesktopChannel,
  type DesktopRequests,
  type DesktopBridge,
  type DesktopPermissionKind,
  type PermissionGuideCopy,
} from "../contracts.ts";
const invoke = <K extends keyof DesktopRequests>(
  channel: K,
  ...args: Parameters<DesktopRequests[K]>
): ReturnType<DesktopRequests[K]> =>
  ipcRenderer.invoke(channel, ...args) as ReturnType<DesktopRequests[K]>;

const bridge: DesktopBridge = Object.freeze({
  chooseMinecraftInstance: () => invoke(DesktopChannel.ChooseMinecraftInstance),
  requestSystemPermission: (kind: DesktopPermissionKind) =>
    invoke(DesktopChannel.RequestSystemPermission, kind),
  openPermissionGuide: (
    kind: DesktopPermissionKind,
    copy: PermissionGuideCopy,
  ) => invoke(DesktopChannel.OpenPermissionGuide, kind, copy),
  closePermissionGuide: () => invoke(DesktopChannel.ClosePermissionGuide),
  setPermissionGuideGranted: (granted: boolean) =>
    invoke(DesktopChannel.SetPermissionGuideGranted, granted),
  onPermissionGuideClosed: (callback: () => void) => {
    const listener = () => callback();
    ipcRenderer.on(DesktopChannel.PermissionGuideClosed, listener);
    return () => {
      ipcRenderer.removeListener(
        DesktopChannel.PermissionGuideClosed,
        listener,
      );
    };
  },
  setGameOverlay: (enabled: boolean) =>
    invoke(DesktopChannel.SetGameOverlay, enabled),
  setPetPanel: (open: boolean) => invoke(DesktopChannel.SetPetPanel, open),
  dragPetWindow: (
    phase: "start" | "move" | "end",
    point?: { x: number; y: number },
  ) => invoke(DesktopChannel.DragPetWindow, { phase, point }),
  setPetHitRegions: (
    regions: { x: number; y: number; width: number; height: number }[],
  ) => invoke(DesktopChannel.SetPetHitRegions, regions),
  getWindowState: () => invoke(DesktopChannel.GetWindowState),
  setWindowMode: (mode: "chat" | "pet") =>
    invoke(DesktopChannel.SetWindowMode, mode),
  setPetClickThrough: (enabled: boolean) =>
    invoke(DesktopChannel.SetPetClickThrough, enabled),
  onWindowStateChanged: (
    callback: (state: import("../contracts.ts").WindowState) => void,
  ) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      state: import("../contracts.ts").WindowState,
    ) => callback(state);
    ipcRenderer.on(DesktopChannel.WindowState, listener);
    return () => {
      ipcRenderer.removeListener(DesktopChannel.WindowState, listener);
    };
  },
  getRuntime: () => invoke(DesktopChannel.GetRuntime),
});
contextBridge.exposeInMainWorld("momoDesktop", bridge);
