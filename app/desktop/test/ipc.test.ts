import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { DesktopChannel, type DesktopBridge } from "../contracts.ts";
import { desktopIpc } from "../main/ipc.ts";

test("desktop requests require the owner main frame, trusted origin and exact arity", () => {
  const frame = { url: "momo://app/index.html" };
  let owner: Pick<WebContents, "id" | "mainFrame"> | undefined = {
    id: 14,
    mainFrame: frame as WebContents["mainFrame"],
  };
  const handlers = new Map<string, Parameters<IpcMain["handle"]>[1]>();
  const handle = desktopIpc(
    { handle: (channel, fn) => void handlers.set(channel, fn) },
    () => owner,
  );
  let quits = 0;
  handle(DesktopChannel.Quit, 0, () => {
    quits++;
  });
  const quit = (id: number, senderFrame: unknown, ...args: unknown[]) =>
    handlers.get(DesktopChannel.Quit)!(
      { sender: { id }, senderFrame } as IpcMainInvokeEvent,
      ...args,
    );
  const seen: unknown[] = [];
  handle(DesktopChannel.SetGameOverlay, 1, (value) => {
    if (typeof value !== "boolean") throw Error("Invalid game overlay");
    seen.push(value);
  });
  const call = (id: number, senderFrame: unknown, ...args: unknown[]) =>
    handlers.get(DesktopChannel.SetGameOverlay)!(
      { sender: { id }, senderFrame } as IpcMainInvokeEvent,
      ...args,
    );

  assert.throws(() => quit(15, frame), /Window access denied/);
  assert.throws(() => quit(14, { ...frame }), /Window access denied/);
  assert.throws(() => quit(14, frame, true), /Window access denied/);
  assert.throws(() => call(15, frame, true), /Window access denied/);
  assert.throws(() => call(14, { ...frame }, true), /Window access denied/);
  frame.url = "https://momo.example/";
  assert.throws(() => quit(14, frame), /Window access denied/);
  assert.throws(() => call(14, frame, true), /Window access denied/);
  frame.url = "momo://app/index.html";
  assert.throws(() => call(14, frame, true, false), /Window access denied/);
  assert.throws(() => call(14, frame, "true"), /Invalid game overlay/);
  call(14, frame, true);
  quit(14, frame);
  owner = undefined;
  assert.throws(() => quit(14, frame), /Window access denied/);
  assert.equal(quits, 1);
  assert.throws(() => call(14, frame, false), /Window access denied/);
  assert.deepEqual(seen, [true]);
});

test("compiled preload exposes only named operations and removes its listeners", async () => {
  let bridge!: DesktopBridge;
  const sent: unknown[][] = [];
  const port = {
    start() {},
    addEventListener() {},
    postMessage() {},
    onmessage: (_message: unknown) => {},
  };
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const source = readFileSync(
    path.join(__dirname, "../preload/index.js"),
    "utf8",
  );
  runInNewContext(source, {
    exports: {},
    setTimeout,
    clearTimeout,
    require(name: string) {
      assert.equal(
        name,
        "electron",
        "Sandboxed preload cannot require local files",
      );
      return {
        contextBridge: {
          exposeInMainWorld(key: string, api: DesktopBridge) {
            assert.equal(key, "momoDesktop");
            bridge = api;
          },
        },
        ipcRenderer: {
          invoke: async (...args: unknown[]) => {
            sent.push(args);
            if (args[0] === DesktopChannel.GetRuntime) {
              listeners.get(DesktopChannel.RuntimePort)!({
                ports: [port],
              });
              return { transport: "message-port", instanceId: "current" };
            }
          },
          on: (channel: string, fn: (...args: unknown[]) => void) =>
            listeners.set(channel, fn),
          removeListener: (channel: string, fn: unknown) => {
            assert.equal(fn, listeners.get(channel));
            listeners.delete(channel);
          },
        },
      };
    },
  });
  assert.equal(Object.isFrozen(bridge), true);
  assert.equal("invoke" in bridge, false);
  await bridge.setWindowMode("pet");
  assert.equal((await bridge.getRuntime()).instanceId, "current");
  await bridge.getRuntime();
  const gameEvents: unknown[] = [];
  const phoneEvents: unknown[] = [];
  const hint = {
    type: "event",
    topic: "minecraft.decision",
    payload: { generation: 3, revision: 9 },
  };
  port.onmessage({ data: hint });
  const offPhone = bridge.onPhoneChanged((event) => phoneEvents.push(event));
  const offGame = bridge.onMinecraftDecision!((event) =>
    gameEvents.push(event),
  );
  assert.deepEqual(
    gameEvents,
    [],
    "Old Minecraft events must never be replayed",
  );
  port.onmessage({ data: hint });
  offGame();
  port.onmessage({ data: hint });
  offPhone();
  assert.deepEqual(gameEvents, [hint.payload]);
  assert.deepEqual(phoneEvents, []);
  const nativeEvent = { sender: "internal" };
  const state = { mode: "pet", clickThrough: false, fullscreen: false };
  const unsubscribe = bridge.onWindowStateChanged((payload) =>
    assert.equal(payload, state),
  );
  listeners.get(DesktopChannel.WindowState)!(nativeEvent, state);
  unsubscribe();
  assert.equal(listeners.size, 0);
  await bridge.quit();
  assert.deepEqual(sent, [
    [DesktopChannel.SetWindowMode, "pet"],
    [DesktopChannel.GetRuntime],
    [DesktopChannel.Quit],
  ]);
});
