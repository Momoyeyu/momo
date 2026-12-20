import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { webRequest } from "../../../contracts/commands";
const request = vi.hoisted(() => vi.fn());
vi.mock("./http", async (original) => ({
  ...(await original<typeof import("./http")>()),
  apiJson: request,
}));
vi.mock("./meetingClient", () => ({ meetingIdentity: () => ({ clientId: "owner", leaseId: "visit" }) }));
beforeEach(() => {
  vi.resetModules();
  request.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});
it("refreshes after mutation instead of returning the recent cached switch state", async () => {
  const client = await import("./minecraftClient");
  request
    .mockResolvedValueOnce({ active: true, paused: false })
    .mockResolvedValueOnce({ active: true, paused: true });
  await client.readMinecraftStatus();
  expect((await client.readMinecraftStatus(true)).paused).toBe(true);
  expect(request).toHaveBeenCalledTimes(2);
  expect(webRequest(request.mock.calls[0][0])).toEqual({ method: "GET", path: "/api/minecraft/status" });
});

it.each([true, false])(
  "binds the selected world, owner and exact permission scope for gameplay=%s",
  async (gameplay) => {
    const client = await import("./minecraftClient");
    const session = {
      id: "session",
      world: "world",
      account: "account",
      ready: true,
      pid: 15,
      playerName: "Player",
    };
    const { signal } = new AbortController();
    request.mockResolvedValueOnce({ sessions: [session] });
    expect(await client.readMinecraftSessions(signal)).toEqual({ sessions: [session] });
    await client.attachMinecraft(session, gameplay);
    await client.controlMinecraftTask(13, "pause");
    await client.controlMinecraftTask(13, "resume");
    await client.stopMinecraft();
    await client.installMinecraftCompanion(" /local/game ");
    expect(request.mock.calls.map(([target]) => webRequest(target))).toEqual([
      { method: "GET", path: "/api/minecraft/sessions" },
      { method: "POST", path: "/api/minecraft/attach" },
      { method: "POST", path: "/api/minecraft/tasks" },
      { method: "POST", path: "/api/minecraft/tasks" },
      { method: "POST", path: "/api/minecraft/stop" },
      { method: "POST", path: "/api/minecraft/install" },
    ]);
    expect(request.mock.calls[0][1].signal).toBe(signal);
    const owner = { clientId: "owner", leaseId: "visit" };
    expect(request.mock.calls.slice(1).map(([, init]) => JSON.parse(init.body))).toEqual([
      {
        ...owner,
        sessionId: "session",
        world: "world",
        account: "account",
        permissions: gameplay
          ? ["game.observe", "game.chat", "game.move", "game.modify"]
          : ["game.observe"],
      },
      { ...owner, generation: 13, action: "pause" },
      { ...owner, generation: 13, action: "resume" },
      {},
      { instancePath: "/local/game" },
    ]);
  },
);
it("a pre-mutation in-flight response cannot overwrite the fresh state", async () => {
  const client = await import("./minecraftClient");
  let old!: (value: unknown) => void;
  request
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          old = resolve;
        }),
    )
    .mockResolvedValueOnce({ active: false });
  const stale = client.readMinecraftStatus();
  await client.readMinecraftStatus(true);
  old({ active: true });
  await stale;
  expect(client.minecraftSnapshot()?.active).toBe(false);
});

it("keeps the window stop control fresh without extra panel reads or polling after sharing ends", async () => {
  vi.useFakeTimers();
  const client = await import("./minecraftClient");
  request.mockResolvedValue({ active: true, mode: "window", permissions: ["game.observe"] });
  await client.readMinecraftStatus();
  const dispose = client.watchSharedGameWindow();
  for (let second = 1; second <= 15; second++) {
    await vi.advanceTimersByTimeAsync(1000);
    if (second % 3 === 1) await client.readMinecraftStatus();
  }
  expect(request).toHaveBeenCalledTimes(6);
  request.mockResolvedValue({ active: false });
  await vi.advanceTimersByTimeAsync(30000);
  expect(request).toHaveBeenCalledTimes(7);
  expect(client.gameWindowActive()).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  dispose();
});

it("disposing a shared window watcher aborts its own status read and releases its timer", async () => {
  vi.useFakeTimers();
  const client = await import("./minecraftClient");
  request.mockResolvedValueOnce({ active: true, mode: "window" }).mockImplementationOnce(() => new Promise(() => {}));
  await client.readMinecraftStatus();
  const dispose = client.watchSharedGameWindow();
  await vi.advanceTimersByTimeAsync(3000);
  expect(request).toHaveBeenCalledTimes(2);
  dispose();
  await vi.advanceTimersByTimeAsync(10000);
  expect(request.mock.calls[1][1].signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds a shared request and never publishes a late value even before the next read", async () => {
  vi.useFakeTimers();
  const client = await import("./minecraftClient");
  let late!: (value: unknown) => void;
  request.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
  const shared = client.readMinecraftStatus();
  expect(client.readMinecraftStatus()).toBe(shared);
  const expired = expect(shared).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.advanceTimersByTimeAsync(5000);
  await expired;
  expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  late({ active: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(client.minecraftSnapshot()).toBeNull();
  request.mockResolvedValueOnce({ active: false });
  expect((await client.readMinecraftStatus()).active).toBe(false);
  expect(request).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("an older timeout cannot clear a forced refresh that is still in flight", async () => {
  vi.useFakeTimers();
  const client = await import("./minecraftClient");
  let finish!: (value: unknown) => void;
  request
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const expired = expect(client.readMinecraftStatus()).rejects.toMatchObject({ name: "TimeoutError" });
  await vi.advanceTimersByTimeAsync(4000);
  const fresh = client.readMinecraftStatus(true);
  await vi.advanceTimersByTimeAsync(1000);
  await expired;
  expect(client.readMinecraftStatus()).toBe(fresh);
  expect(request.mock.calls[1][1].signal.aborted).toBe(false);
  finish({ active: true });
  const result = await fresh;
  expect(await client.readMinecraftStatus()).toBe(result);
  expect(request).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
