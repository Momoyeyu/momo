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

  assert.throws(() => call(15, frame, true), /Window access denied/);
  assert.throws(() => call(14, { ...frame }, true), /Window access denied/);
  frame.url = "https://momo.example/";
  assert.throws(() => call(14, frame, true), /Window access denied/);
  frame.url = "momo://app/index.html";
  assert.throws(() => call(14, frame, true, false), /Window access denied/);
  assert.throws(() => call(14, frame, "true"), /Invalid game overlay/);
  call(14, frame, true);
  owner = undefined;
  assert.throws(() => call(14, frame, false), /Window access denied/);
  assert.deepEqual(seen, [true]);
});

test("compiled preload exposes only named operations and removes its listeners", async () => {
  let bridge!: DesktopBridge;
  const sent: unknown[][] = [];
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
                ports: [
                  {
                    start() {},
                    addEventListener() {},
                    postMessage() {},
                  },
                ],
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
  const nativeEvent = { sender: "internal" };
  const state = { mode: "pet", clickThrough: false, fullscreen: false };
  const unsubscribe = bridge.onWindowStateChanged((payload) =>
    assert.equal(payload, state),
  );
  listeners.get(DesktopChannel.WindowState)!(nativeEvent, state);
  unsubscribe();
  assert.equal(listeners.size, 0);
  assert.deepEqual(sent, [
    [DesktopChannel.SetWindowMode, "pet"],
    [DesktopChannel.GetRuntime],
  ]);
});
