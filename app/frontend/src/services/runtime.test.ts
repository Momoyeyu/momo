import { command } from "../../../contracts/commands";
import { afterEach, expect, it, vi } from "vitest";
import type {
  ReplyFrame,
  RequestFrame,
  RuntimeInfo,
} from "../../../contracts/runtime";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});
it("routes desktop requests with header capability and preserves request headers", async () => {
  vi.stubGlobal("window", {
    momoDesktop: {
      getRuntime: async () => ({
        baseUrl: "http://127.0.0.1:49152",
        token: "private",
      }),
    },
  });
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const { runtimeFetch } = await import("./runtime");
  await runtimeFetch(command("settings.read"), {
    headers: { "content-type": "application/json" },
  });
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("http://127.0.0.1:49152/api/state");
  expect(new Headers(init.headers).get("x-momo-token")).toBe("private");
  expect(new Headers(init.headers).get("content-type")).toBe(
    "application/json",
  );
});
it("keeps web requests same-origin without a token", async () => {
  const fetch = vi.fn(async () => new Response("{}"));
  vi.stubGlobal("fetch", fetch);
  const { runtimeFetch } = await import("./runtime");
  await runtimeFetch(command("settings.read"));
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe("/api/state");
  expect(new Headers(init.headers).has("x-momo-token")).toBe(false);
});
it.each([
  { baseUrl: "http://127.0.0.1:49152" },
  { baseUrl: "https://evil.example", token: "secret" },
  { baseUrl: "http://127.0.0.1:49152/path", token: "secret" },
  { baseUrl: "http://user@127.0.0.1:49152", token: "secret" },
  { baseUrl: "http://127.0.0.1", token: "secret" },
])("rejects an invalid connection without fetching: %j", async (value) => {
  vi.stubGlobal("window", { momoDesktop: { getRuntime: async () => value } });
  const { runtime } = await import("./runtime");
  await expect(runtime()).rejects.toThrow("Invalid desktop runtime");
});
it("allows explicit retry after startup failure without falling back to Web", async () => {
  const getRuntime = vi
    .fn()
    .mockRejectedValueOnce(new Error("Backend startup timed out"))
    .mockResolvedValueOnce({
      baseUrl: "http://127.0.0.1:49152",
      token: "private",
    });
  vi.stubGlobal("window", { momoDesktop: { getRuntime } });
  const { runtime } = await import("./runtime");
  await expect(runtime()).rejects.toThrow("Backend startup timed out");
  await expect(runtime()).resolves.toMatchObject({ token: "private" });
});

it("does not begin a handshake for an already aborted request", async () => {
  const getRuntime = vi.fn();
  vi.stubGlobal("window", { momoDesktop: { getRuntime } });
  const { runtimeFetch } = await import("./runtime");
  await expect(
    runtimeFetch(command("settings.read"), { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(getRuntime).not.toHaveBeenCalled();
});

it("cancels one waiting caller immediately while sharing the native handshake with another", async () => {
  let open!: (value: RuntimeInfo) => void;
  let reply!: (frame: ReplyFrame) => void;
  const getRuntime = vi.fn(
    () =>
      new Promise<RuntimeInfo>((resolve) => {
        open = resolve;
      }),
  );
  const postRuntime = vi.fn((frame: RequestFrame) => {
    reply({ type: "response", id: frame.id, status: 204, end: true });
  });
  vi.stubGlobal("window", {
    momoDesktop: {
      getRuntime,
      postRuntime,
      onRuntimeReply(listener: typeof reply) {
        reply = listener;
        return () => {};
      },
    },
  });
  const { runtimeFetch } = await import("./runtime");
  const controller = new AbortController();
  const cancelled = runtimeFetch(command("settings.read"), {
    signal: controller.signal,
  });
  const second = runtimeFetch(command("memory.list"));
  const timeout = new DOMException("Request deadline reached", "TimeoutError");
  controller.abort(timeout);
  const observed = await Promise.race([
    cancelled.catch((reason) => reason),
    new Promise((resolve) => setTimeout(resolve, 0)),
  ]);
  expect(postRuntime).not.toHaveBeenCalled();
  open({ transport: "tauri-channel", instanceId: "test" });
  expect((await second).status).toBe(204);
  expect(observed).toBe(timeout);
  expect(getRuntime).toHaveBeenCalledOnce();
  expect(postRuntime).toHaveBeenCalledOnce();
  expect(postRuntime.mock.calls[0][0]).toMatchObject({
    type: "request",
    id: 1,
  });
});

it("forgets the resolved native transport when its document channel disconnects", async () => {
  let reply!: (frame: ReplyFrame) => void;
  const getRuntime = vi.fn(async () => ({
    transport: "tauri-channel",
    instanceId: "test",
  }));
  vi.stubGlobal("window", {
    momoDesktop: {
      getRuntime,
      postRuntime: vi.fn(),
      onRuntimeReply(listener: typeof reply) {
        reply = listener;
        return () => {};
      },
    },
  });
  const { runtime } = await import("./runtime");
  const first = await runtime();
  expect(await runtime()).toBe(first);
  reply({ type: "disconnected" });
  const second = await runtime();
  expect(second.native).not.toBe(first.native);
  expect(getRuntime).toHaveBeenCalledTimes(2);
});
