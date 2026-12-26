import { afterEach, expect, it, vi } from "vitest";
import { webRequest, type Address } from "../../../contracts/commands";
vi.mock("./http", async (original) => ({
  ...(await original<typeof import("./http")>()),
  apiJson: vi.fn(),
  apiFetch: vi.fn(),
}));
vi.mock("./meetingClient", () => ({
  meetingIdentity: () => ({ clientId: "test", leaseId: "test" }),
  subscribeMeeting: () => () => {},
  meetingSnapshot: () => ({ attention: { focus: false } }),
}));
import { apiJson } from "./http";
const requests = () =>
  vi.mocked(apiJson).mock.calls.map(([operation]) => webRequest(operation as Address));
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
it("does not start server observation when stopped while video prepares", async () => {
  const play = deferred(),
    stop = vi.fn();
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getDisplayMedia: async () => ({
        getTracks: () => [{ stop }],
        getVideoTracks: () => [{ label: "test" }],
      }),
    },
  });
  vi.stubGlobal("document", { createElement: () => ({ play: () => play.promise }) });
  vi.mocked(apiJson).mockResolvedValue({ observing: false });
  const { startComputer, stopComputer } = await import("./computerClient");
  const started = startComputer();
  await Promise.resolve();
  await stopComputer();
  play.resolve();
  await started;
  expect(stop).toHaveBeenCalled();
  expect(requests()).toEqual([{ method: "POST", path: "/api/computer/stop" }]);
});
it("waits for an in-flight server start before sending stop", async () => {
  const request = deferred();
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getDisplayMedia: async () => ({
        getTracks: () => [{ stop: () => {} }],
        getVideoTracks: () => [{ label: "test" }],
      }),
    },
  });
  vi.stubGlobal("document", { createElement: () => ({ play: async () => {} }) });
  vi.mocked(apiJson).mockImplementation(async (operation) => {
    if (webRequest(operation as Address).path === "/api/computer/start") await request.promise;
    return { observing: false, generation: 1 };
  });
  const { startComputer, stopComputer } = await import("./computerClient");
  const started = startComputer();
  await vi.waitFor(() => expect(requests()).toEqual([{ method: "POST", path: "/api/computer/start" }]));
  const stopped = stopComputer();
  expect(requests()).toHaveLength(1);
  request.resolve();
  await Promise.all([started, stopped]);
  expect(requests().at(-1)).toEqual({ method: "POST", path: "/api/computer/stop" });
});

it("delivers a shared-screen reaction to the active game without starting capture on registration", async () => {
  const { bindScreenReaction, startComputer, stopComputer } = await import("./computerClient");
  const { apiFetch } = await import("./http");
  const uploaded = deferred();
  const startCapture = vi.fn(async () => ({
    getTracks: () => [],
    getVideoTracks: () => [{ label: "test" }],
  }));
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage: vi.fn() }),
    toBlob: (done: (blob: Blob) => void) => done(new Blob()),
  };
  vi.stubGlobal("navigator", { mediaDevices: { getDisplayMedia: startCapture } });
  vi.stubGlobal("document", {
    visibilityState: "visible",
    createElement: (tag: string) =>
      tag === "canvas" ? canvas : { play: async () => {}, videoWidth: 200, videoHeight: 100 },
  });
  vi.mocked(apiJson).mockResolvedValue({
    observing: true,
    generation: 19,
    proactive: true,
    reactions: true,
  });
  vi.mocked(apiFetch).mockImplementation(async () => {
    await uploaded.promise;
    return new Response();
  });
  const old = vi.fn(),
    current = vi.fn();
  const detachOld = bindScreenReaction(old);
  const detachCurrent = bindScreenReaction(current);
  try {
    detachOld();
    expect(startCapture).not.toHaveBeenCalled();
    await startComputer();
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledOnce());
    const [target, init] = vi.mocked(apiFetch).mock.calls[0];
    expect(webRequest(target as Address)).toEqual({ method: "POST", path: "/api/computer/frames" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.body).toBeInstanceOf(FormData);
    expect((init?.body as FormData).get("generation")).toBe("19");
    expect((init?.body as FormData).get("file")).toMatchObject({ name: "frame.jpg" });
    expect(current).not.toHaveBeenCalled();
    uploaded.resolve();
    await vi.waitFor(() => expect(current).toHaveBeenCalledExactlyOnceWith(19));
    expect(old).not.toHaveBeenCalled();
  } finally {
    detachCurrent();
    uploaded.resolve();
    await stopComputer();
  }
});

it("separates local preferences from owner-scoped observation and capture", async () => {
  const client = await import("./computerClient");
  vi.mocked(apiJson).mockResolvedValue({ generation: 17 });
  await client.readComputer();
  await client.configureComputer(true, false);
  await client.setDesktopObservation(true, "settings");
  await client.setDesktopObservation(false);
  await client.captureDesktop();
  expect(requests()).toEqual([
    { method: "GET", path: "/api/computer/status" },
    { method: "PATCH", path: "/api/computer/settings" },
    { method: "PATCH", path: "/api/computer/desktop/observation" },
    { method: "POST", path: "/api/computer/desktop/observation" },
    { method: "POST", path: "/api/computer/desktop/frame" },
  ]);
  const owner = { clientId: "test", leaseId: "test" };
  expect(
    vi
      .mocked(apiJson)
      .mock.calls.slice(1)
      .map(([, init]) => JSON.parse(String(init?.body))),
  ).toEqual([
    { proactive: true, reactions: false },
    { enabled: true },
    { ...owner, enabled: false },
    owner,
  ]);
});

it("does not revive observing state when a status read races a revocation", async () => {
  const client = await import("./computerClient");
  const done = deferred();
  vi.mocked(apiJson)
    .mockReturnValueOnce(done.promise.then(() => ({
      observing: true, generation: 100, desktopAccessGranted: true,
    })))
    .mockResolvedValueOnce({ observing: false, generation: 101, desktopAccessGranted: false });
  const old = client.readComputer();
  client.recordDesktopConsent(false);
  await client.readComputer();
  done.resolve();
  await old;
  expect(client.computerSnapshot().status).toMatchObject({
    observing: false, generation: 101, desktopAccessGranted: false,
  });
});
