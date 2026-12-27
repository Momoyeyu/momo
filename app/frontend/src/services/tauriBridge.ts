import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DesktopWindowBridge, DesktopWindowState } from "./desktopWindow";
import type {
  DesktopHandoff,
  MinecraftDecisionWake,
  Notification,
  ReplyFrame,
  RequestFrame,
  RuntimeBridge,
  RuntimeInfo,
} from "../../../contracts/runtime";
import type { PhoneChange } from "../../../contracts/phone";
import type { SettingsChanged } from "../../../contracts/settings";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const maxChunk = 256 * 1024;

// The same framing runs across the WebView and native pipes. Audio and archives
// remain byte arrays instead of one JSON number per sample.
export function encodeRequest(document: string, frame: RequestFrame) {
  const body = "body" in frame ? frame.body : undefined;
  const header = encoder.encode(
    JSON.stringify({ ...frame, body: undefined, document }),
  );
  const size = body?.byteLength ?? 0;
  if (size > maxChunk || header.length > maxChunk)
    throw Error("Frame too large");
  const bytes = new Uint8Array(8 + header.length + size);
  const prefix = new DataView(bytes.buffer);
  prefix.setUint32(0, header.length);
  prefix.setUint32(4, size);
  bytes.set(header, 8);
  if (body) bytes.set(body, 8 + header.length);
  return bytes;
}

export function decodeReply(bytes: ArrayBuffer): ReplyFrame | Notification {
  const prefix = new DataView(bytes);
  const length = prefix.getUint32(0);
  const size = prefix.getUint32(4);
  if (!length || size > maxChunk || length + 8 + size !== bytes.byteLength)
    throw Error("Invalid reply length");
  const header = JSON.parse(decoder.decode(new Uint8Array(bytes, 8, length)));
  if (size) header.body = new Uint8Array(bytes, 8 + length, size);
  return header;
}

function subscribe<T>(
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

function observe<T>(event: string, listener: (value: T) => void) {
  let active = true;
  const subscribed = listen<T>(event, ({ payload }) => {
    if (active) listener(payload);
  });
  return () => {
    active = false;
    void subscribed.then((cancel) => cancel());
  };
}

function install() {
  const replies = new Set<(frame: ReplyFrame) => void>();
  const phone = new Set<(event: PhoneChange) => void>();
  const settings = new Set<(event: SettingsChanged) => void>();
  const minecraft = new Set<(event: MinecraftDecisionWake) => void>();
  const handoffs = new Set<(event: DesktopHandoff) => void>();
  let phoneCursor: PhoneChange | undefined;
  let settingsCursor: SettingsChanged | undefined;
  let pending: Promise<RuntimeInfo> | undefined;
  let current: Channel<ArrayBuffer> | undefined;
  let documentId: string | undefined;
  let chain = Promise.resolve();

  function disconnect(channel: Channel<ArrayBuffer>) {
    if (current !== channel) return;
    current = pending = documentId = phoneCursor = settingsCursor = undefined;
    for (const fn of replies) fn({ type: "disconnected" });
  }

  function getRuntime() {
    if (pending) return pending;
    const channel = new Channel<ArrayBuffer>();
    current = channel;
    channel.onmessage = (bytes) => {
      if (current !== channel) return;
      let frame: ReplyFrame | Notification;
      try {
        frame = decodeReply(bytes);
      } catch {
        disconnect(channel);
        return;
      }
      if (frame.type === "disconnected") disconnect(channel);
      else if (frame.type !== "event") {
        for (const fn of replies) fn(frame);
      } else if (frame.topic === "phone.changed") {
        phoneCursor = frame.payload;
        for (const fn of phone) fn(frame.payload);
      } else if (frame.topic === "settings.changed") {
        settingsCursor = frame.payload;
        for (const fn of settings) fn(frame.payload);
      } else if (frame.topic === "minecraft.decision") {
        for (const fn of minecraft) fn(frame.payload);
      } else if (frame.topic === "desktop.handoff") {
        for (const fn of handoffs) fn(frame.payload);
      }
    };
    pending = invoke<RuntimeInfo & { document: string }>("connect", {
      replies: channel,
    })
      .then(({ transport, instanceId, document }) => {
        if (current !== channel || !document)
          throw Error("Desktop connection expired");
        documentId = document;
        return { transport, instanceId };
      })
      .catch((error) => {
        disconnect(channel);
        throw error;
      });
    return pending;
  }

  function postRuntime(frame: RequestFrame) {
    const channel = current;
    if (!documentId || !channel) throw Error("Application unavailable");
    const bytes = encodeRequest(documentId, frame);
    // A new IPC call can otherwise overtake an earlier upload or cancellation.
    chain = chain
      .then(async () => {
        if (current === channel) await invoke<void>("submit", bytes);
      })
      .catch(() => disconnect(channel));
  }

  function control<T>(action: string, args: object = {}) {
    return invoke<T>("control", { request: { action, ...args } });
  }
  const bridge: Required<DesktopWindowBridge> &
    RuntimeBridge & { getRuntime(): Promise<RuntimeInfo> } = {
    getRuntime,
    postRuntime,
    onRuntimeReply: (fn) => subscribe(replies, fn),
    onPhoneChanged: (fn) => subscribe(phone, fn, phoneCursor),
    onSettingsChanged: (fn) => subscribe(settings, fn, settingsCursor),
    onMinecraftDecision: (fn) => subscribe(minecraft, fn),
    onDesktopHandoff: (fn) => subscribe(handoffs, fn),
    handBack: (visit) => control("handBack", { visit }),
    // WKWebView decodes nested SVG images after their parent. Use the page
    // already composited in that WebView. Other shells use the DOM renderer.
    snapshotStage: window.navigator?.platform.startsWith("Mac")
      ? (rect) => invoke<ArrayBuffer>("stage_frame", { rect })
      : undefined,
    quit: () => control("quit"),
    async saveBackup(zip) {
      const id = await invoke<number | null>("begin_export", {
        size: zip.size,
      });
      if (id === null) return;
      const send = (data: Uint8Array) => {
        const packet = new Uint8Array(4 + data.length);
        new DataView(packet.buffer).setUint32(0, id);
        packet.set(data, 4);
        return invoke<void>("export_chunk", packet);
      };
      try {
        for (let offset = 0; offset < zip.size; offset += maxChunk) {
          const part = await zip.slice(offset, offset + maxChunk).arrayBuffer();
          await send(new Uint8Array(part));
        }
      } catch (error) {
        await send(new Uint8Array()).catch(() => {});
        throw error;
      }
    },
    chooseMinecraftInstance: () => control("chooseMinecraftInstance"),
    requestSystemPermission: (kind) =>
      control("requestSystemPermission", { kind }),
    openPermissionGuide: (kind, copy) =>
      control("openPermissionGuide", { kind, copy }),
    closePermissionGuide: () => control("closePermissionGuide"),
    setPermissionGuideGranted: (granted) =>
      control("permissionGuideGranted", { granted }),
    onPermissionGuideClosed: (fn) => observe("momo-permission-closed", fn),
    getWindowState: () => control("state"),
    setGameOverlay: (enabled) => control("overlay", { enabled }),
    setWindowMode: (mode) => control("mode", { mode }),
    setPetPanel: (open) => control("panel", { open }),
    setPetClickThrough: (enabled) => control("clickThrough", { enabled }),
    setPetHitRegions: (regions) => control("regions", { regions }),
    finishTitleDrag: (dx, dy) => control("finishTitleDrag", { dx, dy }),
    dragPetWindow: (phase, point) => control("drag", { phase, point }),
    onWindowStateChanged: (fn) =>
      observe<DesktopWindowState>("momo-window-state", fn),
  };
  Object.defineProperty(window, "momoDesktop", {
    value: Object.freeze(bridge),
  });
  window.addEventListener(
    "keydown",
    (event) => {
      if (
        event.key !== "F11" ||
        !event.isTrusted ||
        event.isComposing ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey
      )
        return;
      event.preventDefault();
      if (!event.repeat) void control("toggleFullscreen");
    },
    true,
  );
}

if (typeof window !== "undefined" && isTauri() && window === window.top)
  install();
