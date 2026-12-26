import { webRequest, type Address } from "../../../contracts/commands";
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
let connected: Runtime | undefined;
let pending: Promise<Runtime> | undefined;
export function desktop(): boolean {
  return typeof window !== "undefined" && "momoDesktop" in window;
}
async function resolveDesktopRuntime(): Promise<Runtime> {
  const value = await window.momoDesktop!.getRuntime();
  if ("transport" in value) {
    const bridge = window.momoDesktop!;
    if (
      value.transport !== "tauri-channel" ||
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
          connected = undefined;
        },
      ),
    };
  }
  if (
    !import.meta.env.DEV ||
    (typeof location !== "undefined" && (location.protocol === "tauri:" || location.hostname === "tauri.localhost"))
  )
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
export function runtime(signal?: AbortSignal | null): Promise<Runtime> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!desktop()) return Promise.resolve({ baseUrl: "" });
  if (connected) return Promise.resolve(connected);
  const connecting = (pending ??= resolveDesktopRuntime()
    .then((value) => (connected = value))
    .finally(() => {
      pending = undefined;
    }));
  if (!signal) return connecting;

  // The handshake belongs to the document. Each caller owns only its wait.
  return new Promise<Runtime>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    connecting
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
export async function runtimeFetch(
  target: Address,
  init?: RequestInit,
): Promise<Response> {
  const rt = await runtime(init?.signal);
  if (rt.native) return rt.native.request(target, init);
  const { path, method } = webRequest(target);
  const headers = new Headers(init?.headers);
  if (rt.token) headers.set("x-momo-token", rt.token);
  return fetch(`${rt.baseUrl}${path}`, { ...init, method, headers });
}
