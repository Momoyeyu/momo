import { contextBridge, ipcRenderer } from "electron";
import type { PhoneChange } from "../../contracts/phone";
import type { SettingsChanged } from "../../contracts/settings";
import type {
  MinecraftDecisionWake,
  Notification,
  ReplyFrame,
  RequestFrame,
} from "../../contracts/runtime";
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

// Kept in the isolated world. No Electron event or privileged port crosses contextBridge.
const replies = new Set<(frame: ReplyFrame) => void>();
const phone = new Set<(event: PhoneChange) => void>();
const minecraft = new Set<(event: MinecraftDecisionWake) => void>();
const settings = new Set<(event: SettingsChanged) => void>();
let phoneCursor: PhoneChange | undefined;
let settingsCursor: SettingsChanged | undefined;
let port: MessagePort | undefined;
let pending: ReturnType<DesktopBridge["getRuntime"]> | undefined;

function listen<T>(
  listeners: Set<(value: T) => void>,
  fn: (value: T) => void,
  latest?: T,
) {
  listeners.add(fn);
  if (latest) fn(latest);
  return () => {
    listeners.delete(fn);
  };
}

function attach(next: MessagePort) {
  port = next;
  next.onmessage = ({ data }: MessageEvent<Notification | ReplyFrame>) => {
    if (data.type !== "event") {
      for (const listener of replies) listener(data);
    } else if (data.topic === "phone.changed") {
      phoneCursor = data.payload;
      for (const listener of phone) listener(data.payload);
    } else if (data.topic === "minecraft.decision" && port === next) {
      for (const listener of minecraft) listener(data.payload);
    } else if (data.topic === "settings.changed") {
      settingsCursor = data.payload;
      for (const listener of settings) listener(data.payload);
    }
  };
  next.addEventListener("close", () => {
    if (port !== next) return;
    port = pending = phoneCursor = settingsCursor = undefined;
    for (const listener of replies) listener({ type: "disconnected" });
  });
  next.start();
}

function getRuntime() {
  if (pending) return pending;
  let unsubscribe: () => void;
  let received: MessagePort | undefined;
  const connected = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error("Application connection timed out")),
      60_000,
    );
    function receive(event: Electron.IpcRendererEvent) {
      if (event.ports.length !== 1)
        return reject(Error("Missing application port"));
      received = event.ports[0];
      resolve();
    }
    ipcRenderer.on(DesktopChannel.RuntimePort, receive);
    unsubscribe = () => {
      clearTimeout(timer);
      ipcRenderer.removeListener(DesktopChannel.RuntimePort, receive);
    };
  });
  pending = Promise.all([invoke(DesktopChannel.GetRuntime), connected])
    .then(([info]) => {
      attach(received!);
      return info;
    })
    .catch((error) => {
      received?.close();
      pending = undefined;
      throw error;
    })
    .finally(() => unsubscribe());
  return pending;
}

const bridge: DesktopBridge = Object.freeze({
  quit: () => invoke(DesktopChannel.Quit),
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
  getRuntime,
  postRuntime(frame: RequestFrame) {
    if (!port) throw Error("Application unavailable");
    port.postMessage(frame);
  },
  onRuntimeReply: (fn: (frame: ReplyFrame) => void) => listen(replies, fn),
  onPhoneChanged: (fn: (event: PhoneChange) => void) =>
    listen(phone, fn, phoneCursor),
  onMinecraftDecision: (fn: (event: MinecraftDecisionWake) => void) =>
    listen(minecraft, fn),
  onSettingsChanged: (fn: (event: SettingsChanged) => void) =>
    listen(settings, fn, settingsCursor),
});
contextBridge.exposeInMainWorld("momoDesktop", bridge);
