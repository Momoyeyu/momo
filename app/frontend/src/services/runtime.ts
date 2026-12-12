import type { DesktopWindowBridge } from "./desktopWindow";
import { NativeTransport } from "./nativeTransport";
import type { RuntimeBridge, RuntimeInfo } from "../../../contracts/runtime";
/** The browser and isolated HTTP fixtures share one origin adapter. */
export interface Runtime {
  baseUrl: string;
  token?: string;
  native?: NativeTransport;
}
declare global {
  interface Window {
    momoDesktop?: { getRuntime(): Promise<Runtime | RuntimeInfo> } & Partial<
      DesktopWindowBridge & RuntimeBridge
    >;
  }
}
let pending: Promise<Runtime> | undefined;
export function desktop(): boolean {
  return typeof window !== "undefined" && "momoDesktop" in window;
}
async function resolveDesktopRuntime(): Promise<Runtime> {
  const value = await window.momoDesktop!.getRuntime();
  if ("transport" in value) {
    const bridge = window.momoDesktop!;
    if (
      value.transport !== "message-port" ||
      !value.instanceId ||
      !bridge.postRuntime ||
      !bridge.onRuntimeReply
    )
      throw Error("Invalid desktop runtime");
    return {
      baseUrl: "",
      native: new NativeTransport(
        {
          postRuntime: bridge.postRuntime,
          onRuntimeReply: bridge.onRuntimeReply,
        },
        () => {
          pending = undefined;
        },
      ),
    };
  }
  if (typeof location !== "undefined" && location.protocol === "momo:")
    throw Error("Invalid desktop runtime");
  const url = new URL(value.baseUrl);
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    !url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    typeof value.token !== "string" ||
    !value.token
  )
    throw new Error("Invalid desktop runtime");
  return value;
}
export function runtime(): Promise<Runtime> {
  if (!desktop()) return Promise.resolve({ baseUrl: "" });
  pending ??= resolveDesktopRuntime().catch((error) => {
    pending = undefined;
    throw error;
  });
  return pending;
}
export async function runtimeFetch(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const rt = await runtime();
  if (!path.startsWith("/api/")) return fetch(path, init);
  if (rt.native) return rt.native.request(path, init);
  const headers = new Headers(init?.headers);
  if (rt.token) headers.set("x-momo-token", rt.token);
  return fetch(`${rt.baseUrl}${path}`, { ...init, headers });
}
