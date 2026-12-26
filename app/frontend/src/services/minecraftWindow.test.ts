import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReplyFrame, RequestFrame } from "../../../contracts/runtime";

const { owner, attention } = vi.hoisted(() => ({
  owner: { leaseId: "lease", clientId: "client" }, attention: { focus: false },
}));
vi.mock("./meetingClient", () => ({
  meetingIdentity: () => ({ ...owner }),
  meetingSnapshot: () => ({ attention }),
}));

const scope = { plugin: "computer", purpose: "minecraft" };
const selection = "a8".repeat(16);
const target = { windowId: 81, ownerPid: 321, name: "Game", title: "Minecraft", selection };
const commands: [string, unknown][] = [];
const resume = (perform: () => Promise<void>) => perform();
let missing: string[];

beforeEach(async () => {
  owner.leaseId = "lease";
  attention.focus = false;
  missing = [];
  commands.length = 0;
  let reply!: (frame: ReplyFrame) => void;
  vi.stubGlobal("window", {
    momoDesktop: {
      getRuntime: async () => ({ transport: "tauri-channel", instanceId: "window-test" }),
      onRuntimeReply(fn: typeof reply) { reply = fn; return () => {}; },
      postRuntime(frame: RequestFrame) {
        if (frame.type !== "request") return;
        commands.push([frame.command, frame.body && JSON.parse(new TextDecoder().decode(frame.body))]);
        const responses: Record<string, unknown> = {
          "extensions.activities": { enabled: { computer: false, browser: false, minecraft: false }, gameWindow: true },
          "computer.access": { available: true, granted: true },
          "computer.precheck": { missing },
          "native.targets": { targets: [{ ...target, ownerPid: 0 }, { ...target, selection: "" }, target] },
          "native.start": { active: true },
          "native.stop": { active: false },
          "minecraft.status": { active: true, mode: "window", generation: 7 },
        };
        const body = new TextEncoder().encode(JSON.stringify(responses[frame.command]));
        reply({ type: "response", id: frame.id, status: 200, body, end: true });
      },
    },
  });
  const { refreshActivities } = await import("./extensionActivities");
  await refreshActivities();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("lists valid windows on request and carries the host selection into view-only sharing", async () => {
  const { requestGameWindow, stopGameWindow, gameWindowId } = await import("./minecraftWindow");
  const { signal } = new AbortController();
  const receive = vi.fn();
  expect(commands).toEqual([["extensions.activities", undefined]]);
  await requestGameWindow({ operation: "targets", receive }, signal, resume);
  expect(receive).toHaveBeenCalledWith([target]);
  expect(gameWindowId(target)).toBe("window-81-321");
  await requestGameWindow({ operation: "observe", target }, signal, resume);
  await stopGameWindow(7);
  expect(commands.filter(([id]) => id !== "computer.access").slice(1)).toEqual([
    ["computer.precheck", { operation: "targets" }],
    ["native.targets", scope],
    ["computer.precheck", { operation: "observe" }],
    ["native.start", { ...owner, ...scope, windowId: 81, ownerPid: 321, selection, permissions: ["observe"] }],
    ["native.stop", { purpose: "minecraft", generation: 7 }],
  ]);
});

it.each(["continue", "close", "focus", "lease", "another game"])(
  "checks the original window request after the permission dialog (%s)",
  async (edge) => {
    const { requestGameWindow } = await import("./minecraftWindow");
    const { clearPermissionRequest, permissionRequestSnapshot } = await import("./desktopPermissionGate");
    const controller = new AbortController();
    missing = ["input"];
    const performed = await requestGameWindow({ operation: "control", target }, controller.signal, resume);
    expect(performed).toBe(false);
    const request = permissionRequestSnapshot()!;
    expect(request).toMatchObject({ operation: "control", missing: ["input"] });
    expect(commands.some(([name]) => name.startsWith("native."))).toBe(false);
    if (edge === "close") controller.abort();
    else clearPermissionRequest(request);
    expect(permissionRequestSnapshot()).toBeNull();
    missing = [];
    if (edge === "lease") owner.leaseId = "replacement";
    if (edge === "focus") attention.focus = true;
    if (edge === "another game") await (await import("./minecraftClient")).readMinecraftStatus();
    if (edge !== "continue") {
      await expect(request.continueAction()).rejects.toThrow();
      expect(commands.some(([name]) => name.startsWith("native."))).toBe(false);
      return;
    }
    await request.continueAction();
    expect(commands.at(-1)).toEqual([
      "native.start", { ...owner, ...scope, windowId: 81, ownerPid: 321, selection, permissions: ["observe", "interact"] },
    ]);
  },
);
