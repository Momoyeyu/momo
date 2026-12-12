import { beforeEach, expect, it, vi } from "vitest";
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
