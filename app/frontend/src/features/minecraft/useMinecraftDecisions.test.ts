import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MinecraftDecisionWake, ReplyFrame, RequestFrame } from "../../../../contracts/runtime";

const { read, owner, attention, listeners } = vi.hoisted(() => ({
  read: vi.fn(),
  owner: vi.fn(),
  attention: { focus: false, busy: false },
  listeners: new Set<() => void>(),
}));
vi.mock("../../services/http", () => ({ apiJson: read, jsonBody: vi.fn() }));
vi.mock("../../services/meetingClient", () => ({
  meetingIdentity: owner,
  meetingSnapshot: () => ({ attention }),
  subscribeMeeting(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
}));

const ready = { generation: 4, active: true, autonomous: true, decisionNeeded: true, paused: false };
let notify: (event: MinecraftDecisionWake) => void;
let close: () => void;
const detached = vi.fn();
const send = vi.fn();
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function start(native = true) {
  vi.stubGlobal("window", {
    momoDesktop: native
      ? {
          onMinecraftDecision(fn: typeof notify) {
            notify = fn;
            return detached;
          },
        }
      : {},
  });
  const { watchMinecraftDecisions } = await import("./useMinecraftDecisions");
  close = watchMinecraftDecisions(send);
  await advance(0);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
  vi.resetAllMocks();
  owner.mockReturnValue({ clientId: "owner", leaseId: "first" });
  attention.busy = attention.focus = false;
  read.mockResolvedValue({ ...ready, decisionNeeded: false });
});

afterEach(() => {
  close();
  expect(listeners.size).toBe(0);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("a burst of private-free hints bypasses the recent cache and sends one checked decision", async () => {
  await start();
  read.mockResolvedValue({ ...ready, wakeRevision: 3 });
  for (const revision of [1, 2, 1, 3, 3]) notify({ generation: 4, revision });
  expect(send).not.toHaveBeenCalled();
  await advance(2);
  expect(read).toHaveBeenCalledTimes(2);
  expect(send.mock.calls).toEqual([[4]]);
  for (const revision of [-1, 0, 3, NaN, 3.2]) notify({ generation: 4, revision });
  notify({ generation: 3, revision: 4 });
  await advance(700);
  expect(read).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledOnce();
});

it("never sends Fabric decisions from a game window, even with a stale wake hint", async () => {
  read.mockResolvedValue({ ...ready, mode: "window", permissions: ["game.observe", "game.move"] });
  await start();
  notify({ generation: 4, revision: 1 });
  await advance(2100);
  expect(read).toHaveBeenCalledTimes(3);
  expect(send).not.toHaveBeenCalled();
});

it("a newer hint invalidates an in-flight read and only one trailing read can send", async () => {
  let resolve!: (value: unknown) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await start();
  notify({ generation: 4, revision: 1 });
  notify({ generation: 4, revision: 2 });
  read.mockResolvedValue({ ...ready, paused: true });
  resolve(ready);
  await advance(5);
  expect(read).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

it("a short task waits for the precise cooldown and checks status again before sending", async () => {
  await start();
  read.mockResolvedValueOnce({ ...ready, decisionDelayMs: 350 }).mockResolvedValueOnce(ready);
  notify({ generation: 4, revision: 1 });
  await advance(349);
  expect(send).not.toHaveBeenCalled();
  await advance(2);
  expect(read).toHaveBeenCalledTimes(3);
  expect(send.mock.calls).toEqual([[4]]);
});

it("defers a terminal event until the ongoing conversation releases attention", async () => {
  await start();
  attention.busy = true;
  read.mockResolvedValue(ready);
  notify({ generation: 4, revision: 1 });
  await advance(900);
  expect(read).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  attention.busy = false;
  listeners.forEach((fn) => fn());
  await advance(1);
  expect(send.mock.calls).toEqual([[4]]);
});

it.each(["replacement", "pause", "focus", "busy", "stopped", "no grant", "disconnect", "old read"])(
  "never sends with %s after a notification",
  async (edge) => {
    await start();
    let resolve!: (value: unknown) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    notify({ generation: 4, revision: 3 });
    await advance(1);
    const result = { ...ready, wakeRevision: 3 };
    if (edge === "replacement") result.generation = 5;
    if (edge === "pause") result.paused = true;
    if (edge === "focus") attention.focus = true;
    if (edge === "busy") attention.busy = true;
    if (edge === "stopped") result.active = false;
    if (edge === "no grant") result.autonomous = false;
    if (edge === "disconnect") owner.mockReturnValue({ clientId: "owner", leaseId: "new" });
    if (edge === "old read") result.wakeRevision = 2;
    resolve(result);
    await advance(50);
    expect(send).not.toHaveBeenCalled();
  },
);

it("the old shell uses the existing idle cadence with no notification support", async () => {
  await start(false);
  read.mockResolvedValueOnce(ready);
  await advance(1999);
  expect(read).toHaveBeenCalledOnce();
  await advance(1);
  expect(send.mock.calls).toEqual([[4]]);
});

it("lost reads and missed notifications recover without a spin or a duplicate subscription", async () => {
  await start();
  read.mockRejectedValueOnce(new Error("no response")).mockResolvedValueOnce(ready);
  notify({ generation: 4, revision: 1 });
  await advance(1800);
  expect(send).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(2);
  await advance(201);
  expect(send.mock.calls).toEqual([[4]]);
  close();
  expect(detached).toHaveBeenCalledOnce();
  notify({ generation: 4, revision: 2 });
  await advance(5000);
  expect(read).toHaveBeenCalledTimes(3);
});

it("a notification already covered by a fallback attempt cannot send the same receipt twice", async () => {
  read.mockResolvedValue({ ...ready, wakeRevision: 7 });
  await start();
  notify({ generation: 4, revision: 7 });
  await advance(500);
  expect(send.mock.calls).toEqual([[4]]);
  expect(read).toHaveBeenCalledOnce();
});

it("a broken native subscription still permits a later polling read", async () => {
  vi.stubGlobal("window", {
    momoDesktop: {
      onMinecraftDecision() {
        throw new Error("disconnected");
      },
    },
  });
  const { watchMinecraftDecisions } = await import("./useMinecraftDecisions");
  close = watchMinecraftDecisions(send);
  await advance(0);
  read.mockResolvedValue(ready);
  await advance(2000);
  expect(send.mock.calls).toEqual([[4]]);
});

it("recovers a stuck status read with one trailing check for the newest hint", async () => {
  let late!: (value: unknown) => void;
  // The bridge deliberately ignores cancellation. It can even reply after the retry.
  read.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
  await start();
  const client = await import("../../services/minecraftClient");
  const current = { ...ready, wakeRevision: 100 };
  read.mockResolvedValueOnce(current);
  for (let revision = 1; revision <= 100; revision++) notify({ generation: 4, revision });
  await advance(4999);
  expect(read).toHaveBeenCalledTimes(1);
  await advance(2);
  expect(read.mock.calls[0][1].signal.aborted).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  expect(send.mock.calls).toEqual([[4]]);
  late({ ...ready, generation: 3 });
  await advance(1);
  expect(client.minecraftSnapshot()).toBe(current);
  expect(send).toHaveBeenCalledOnce();
});

it("a stalled fallback retries on the normal cadence without a notification or a tight loop", async () => {
  read.mockImplementationOnce(() => new Promise(() => {}));
  await start(false);
  read.mockResolvedValueOnce(ready);
  await advance(6999);
  expect(read).toHaveBeenCalledTimes(1);
  await advance(2);
  expect(send.mock.calls).toEqual([[4]]);
  await advance(6000);
  expect(read).toHaveBeenCalledTimes(5);
  expect(send).toHaveBeenCalledOnce();
});

it("after a timeout the fallback joins a newer pending panel refresh", async () => {
  read.mockImplementationOnce(() => new Promise(() => {}));
  await start();
  await advance(4000);
  const client = await import("../../services/minecraftClient");
  let finish!: (value: unknown) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const panel = client.readMinecraftStatus(true);
  await advance(3001);
  expect(read).toHaveBeenCalledTimes(2);
  finish(ready);
  await panel;
  await advance(1);
  expect(send.mock.calls).toEqual([[4]]);
});

it("a remount owns one fallback timer and cannot send from the old read", async () => {
  let late!: (value: unknown) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
  await start();
  const oldHint = notify;
  close();
  await start();
  late(ready);
  oldHint({ generation: 4, revision: 1 });
  await advance(4001);
  expect(read).toHaveBeenCalledTimes(4);
  expect(send).not.toHaveBeenCalled();
  expect(listeners.size).toBe(1);
  expect(vi.getTimerCount()).toBe(1);
});

it.each(["lease", "focus", "dispose"])("withdraws an in-flight decision read on %s", async (edge) => {
  let late!: (value: unknown) => void;
  await start();
  read.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
  notify({ generation: 4, revision: 1 });
  await advance(1);
  if (edge === "lease") owner.mockReturnValue({ clientId: "owner", leaseId: "next" });
  if (edge === "focus") attention.focus = true;
  if (edge === "dispose") close();
  listeners.forEach((fn) => fn());
  await advance(1);
  expect(read.mock.calls[1][1].signal.aborted).toBe(true);
  late(ready);
  await advance(100);
  expect(send).not.toHaveBeenCalled();
  close();
  expect(detached).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("disposing the watcher does not cancel a status read shared with the game panel", async () => {
  let finish!: (value: unknown) => void;
  read.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  await start();
  const client = await import("../../services/minecraftClient");
  const panel = client.readMinecraftStatus();
  close();
  expect(read.mock.calls[0][1].signal.aborted).toBe(false);
  finish(ready);
  await expect(panel).resolves.toBe(ready);
  expect(client.minecraftSnapshot()).toBe(ready);
  await advance(8000);
  expect(send).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("shares the existing 2s fallback and 3s panel refresh cadence for a full minute", async () => {
  await start();
  const client = await import("../../services/minecraftClient");
  for (let second = 1; second <= 60; second++) {
    await advance(1000);
    if (second % 3 === 0) await client.readMinecraftStatus();
  }
  // Initial read, 30 fallback checks, plus only the 10 non-overlapping panel reads.
  expect(read).toHaveBeenCalledTimes(41);
  expect(send).not.toHaveBeenCalled();
  close();
  expect(vi.getTimerCount()).toBe(0);
});

it("the real transport cancels a stalled exchange once and ignores its late reply", async () => {
  const frames: RequestFrame[] = [];
  let reply!: (frame: ReplyFrame) => void;
  vi.stubGlobal("window", {
    momoDesktop: {
      getRuntime: async () => ({ transport: "tauri-channel", instanceId: "test" }),
      postRuntime: (frame: RequestFrame) => frames.push(frame),
      onRuntimeReply(fn: typeof reply) {
        reply = fn;
        return () => {};
      },
      onMinecraftDecision(fn: typeof notify) {
        notify = fn;
        return detached;
      },
    },
  });
  const http = await vi.importActual<typeof import("../../services/http")>("../../services/http");
  read.mockImplementation(http.apiJson);
  const { watchMinecraftDecisions } = await import("./useMinecraftDecisions");
  close = watchMinecraftDecisions(send);
  await advance(0);
  for (let revision = 1; revision <= 100; revision++) notify({ generation: 4, revision });
  await advance(5001);
  expect(frames.map(({ type, id }) => [type, id])).toEqual([
    ["request", 1], ["cancel", 1], ["request", 2],
  ]);
  const body = new TextEncoder().encode(JSON.stringify({ ...ready, wakeRevision: 100 }));
  reply({ type: "response", id: 1, status: 200, body, end: true });
  await advance(1);
  expect(send).not.toHaveBeenCalled();
  reply({ type: "response", id: 2, status: 200, body, end: true });
  await advance(1);
  expect(send.mock.calls).toEqual([[4]]);
  close();
  await advance(8000);
  expect(frames).toHaveLength(3);
});
