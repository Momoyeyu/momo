import { afterEach, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {},
  invoke,
  isTauri: () => true,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

async function install(top = true, platform = "Win32") {
  const page = { addEventListener: vi.fn(), navigator: { platform } };
  vi.stubGlobal("window", Object.assign(page, { top: top ? page : {} }));
  await import("./tauriBridge");
  return window.momoDesktop!;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  invoke.mockReset();
});

it("does not expose a second bridge to a child frame", async () => {
  expect(await install(false)).toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
});

it("only exposes WebView textures on the Mac player", async () => {
  const bridge = await install(true, "MacIntel");
  const png = new ArrayBuffer(8);
  invoke.mockResolvedValueOnce(png);
  const bounds = [0, 0.05, 1, 0.9] as const;
  expect(await bridge.snapshotStage!([...bounds])).toBe(png);
  expect(invoke).toHaveBeenCalledWith("stage_frame", { rect: bounds });
});

it("keeps the DOM texture path on WebView2", async () => {
  expect((await install()).snapshotStage).toBeUndefined();
});

it("delivers handoff exactly on the current channel and bypasses an unfinished upload", async () => {
  const bridge = await install(true, "MacIntel");
  const session = { transport: "tauri-channel", instanceId: "fixture", document: "a".repeat(64) };
  invoke.mockResolvedValueOnce(session);
  await bridge.getRuntime();
  const signal = { leaseId: "visit", revision: 42 };
  const bytes = new TextEncoder().encode(JSON.stringify({
    type: "event", topic: "desktop.handoff", payload: signal,
  }));
  const packet = new Uint8Array(8 + bytes.length);
  new DataView(packet.buffer).setUint32(0, bytes.length);
  packet.set(bytes, 8);
  const old = invoke.mock.calls[0]![1].replies;
  const stop = vi.fn();
  const unsubscribe = bridge.onDesktopHandoff!(stop);
  old.onmessage(packet.buffer);
  expect(stop).toHaveBeenCalledExactlyOnceWith(signal);
  unsubscribe();
  const next = vi.fn();
  bridge.onDesktopHandoff!(next);
  expect(next).not.toHaveBeenCalled();
  let release!: () => void;
  invoke.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
  bridge.postRuntime!({ type: "pcm", id: 5, body: new Uint8Array(1) });
  await Promise.resolve();
  await bridge.handBack!(signal);
  expect(invoke).toHaveBeenLastCalledWith("control", { request: { action: "handBack", visit: signal } });
  release();
  old.onmessage(new ArrayBuffer(1));
  invoke.mockResolvedValueOnce({ ...session, document: "b".repeat(64) });
  await bridge.getRuntime();
  old.onmessage(packet.buffer);
  expect(next).not.toHaveBeenCalled();
});

it("shares a handshake, serializes uploads and rejects late frames after reconnect", async () => {
  const bridge = await install();
  const session = { instanceId: "one", transport: "tauri-channel" };
  invoke.mockResolvedValueOnce({ ...session, document: "a".repeat(64) });
  const reply = vi.fn();
  bridge.onRuntimeReply!(reply);
  expect(await Promise.all([bridge.getRuntime(), bridge.getRuntime()])).toEqual(
    [session, session],
  );
  expect(invoke).toHaveBeenCalledTimes(1);
  const old = invoke.mock.calls[0][1].replies;
  let release!: () => void;
  const submitted = new Promise<void>((resolve) => {
    release = resolve;
  });
  invoke.mockReturnValueOnce(submitted);
  bridge.postRuntime!({
    type: "pcm",
    id: 18,
    body: Uint8Array.of(0, 255, 128),
  });
  bridge.postRuntime!({ type: "cancel", id: 18 });
  await Promise.resolve();
  expect(invoke).toHaveBeenCalledTimes(2);
  const [name, bytes] = invoke.mock.calls[1];
  expect(name).toBe("submit");
  const prefix = new DataView(bytes.buffer);
  const size = prefix.getUint32(0);
  expect(prefix.getUint32(4)).toBe(3);
  expect(
    JSON.parse(new TextDecoder().decode(bytes.slice(8, 8 + size))),
  ).toEqual({
    type: "pcm",
    id: 18,
    document: "a".repeat(64),
  });
  expect([...bytes.slice(8 + size)]).toEqual([0, 255, 128]);
  release();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
  old.onmessage(new ArrayBuffer(7));
  expect(reply).toHaveBeenCalledWith({ type: "disconnected" });
  invoke.mockResolvedValueOnce({ ...session, document: "b".repeat(64) });
  await bridge.getRuntime();
  old.onmessage(new ArrayBuffer(7));
  expect(reply).toHaveBeenCalledTimes(1);
  expect(() =>
    bridge.postRuntime!({ type: "pcm", id: 19, body: new Uint8Array(262145) }),
  ).toThrow(/too large/);
});

it("exports bounded raw chunks, honors picker cancellation and aborts an interrupted write", async () => {
  const bridge = await install();
  const zip = new Blob([new Uint8Array(262144), Uint8Array.of(31)]);
  invoke.mockResolvedValueOnce(null);
  await bridge.saveBackup!(zip);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenLastCalledWith("begin_export", { size: 262145 });
  invoke.mockReset().mockResolvedValueOnce(513).mockResolvedValue(undefined);
  await bridge.saveBackup!(zip);
  expect(invoke.mock.calls[1][1].byteLength).toBe(262148);
  expect(invoke).toHaveBeenLastCalledWith(
    "export_chunk",
    Uint8Array.of(0, 0, 2, 1, 31),
  );
  invoke
    .mockReset()
    .mockResolvedValueOnce(7)
    .mockRejectedValueOnce(Error("disk full"))
    .mockResolvedValue(undefined);
  await expect(bridge.saveBackup!(zip)).rejects.toThrow("disk full");
  expect(invoke).toHaveBeenLastCalledWith(
    "export_chunk",
    Uint8Array.of(0, 0, 0, 7),
  );
});
