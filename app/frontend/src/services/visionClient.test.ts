import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { webRequest } from "../../../contracts/commands";
import { desktop, runtimeFetch } from "./runtime";
import {
  deleteImage,
  observeImage,
  observeVoice,
  probeVision,
  readImage,
  uploadImage,
  visionStatus,
  webVoiceSource,
} from "./visionClient";

vi.mock("./runtime", () => ({ runtimeFetch: vi.fn(), desktop: vi.fn() }));

const request = vi.mocked(runtimeFetch);
const image = { id: "fixture", mime: "image/jpeg", width: 12, height: 10 };
const settle = () => new Promise((resolve) => setImmediate(resolve));

function route(index: number) {
  const [address, init] = request.mock.calls[index];
  expect(address).toHaveProperty("command");
  if (typeof address === "string") throw Error("Expected a named command");
  expect(init?.method).toBeUndefined();
  return webRequest(address);
}

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it("sends model capabilities and probes through typed POST commands with the original signal", async () => {
  const config = {
    url: "https://fixture.test",
    key: "private",
    model: "test",
    thinking: false,
  };
  const { signal } = new AbortController();
  request
    .mockResolvedValueOnce(Response.json({ verified: true }))
    .mockResolvedValueOnce(Response.json({ ok: true, detail: "verified" }));
  expect(await visionStatus(config, signal)).toEqual({ verified: true });
  expect(await probeVision(config, signal)).toEqual({
    ok: true,
    detail: "verified",
  });
  expect(route(0)).toEqual({ method: "POST", path: "/api/vision/capability" });
  expect(route(1)).toEqual({ method: "POST", path: "/api/vision/probe" });
  for (const [, init] of request.mock.calls) {
    expect(init?.signal).toBe(signal);
    expect(init?.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual(config);
  }
});

it("uploads an image using FormData and reads the opaque preview as bytes", async () => {
  const { signal } = new AbortController();
  const file = new File(["photo"], "photo.png", { type: "image/png" });
  request
    .mockResolvedValueOnce(Response.json(image))
    .mockResolvedValueOnce(new Response("preview"));
  expect(await uploadImage(file, signal)).toEqual(image);
  expect(await (await readImage("image id", signal)).text()).toBe("preview");
  expect(route(0)).toEqual({ method: "POST", path: "/api/vision/images" });
  expect(route(1)).toEqual({
    method: "GET",
    path: "/api/vision/images/image%20id",
  });
  expect((request.mock.calls[0][1]?.body as FormData).get("file")).toBe(file);
  expect(request.mock.calls[0][1]?.headers).toBeUndefined();
  expect(request.mock.calls[1][1]?.signal).toBe(signal);
});

it("keeps localized failures and never forwards arbitrary provider diagnostics", async () => {
  const file = new File([], "photo.png");
  const { signal } = new AbortController();
  request
    .mockResolvedValueOnce(
      Response.json({ detail: "vision.size" }, { status: 400 }),
    )
    .mockResolvedValueOnce(
      Response.json({ detail: "private message" }, { status: 400 }),
    )
    .mockResolvedValueOnce(new Response("bad", { status: 500 }));
  await expect(uploadImage(file, signal)).rejects.toThrow("vision.size");
  await expect(uploadImage(file, signal)).rejects.toThrow(
    "vision.uploadFailed",
  );
  await expect(uploadImage(file, signal)).rejects.toThrow(
    "vision.uploadFailed",
  );
});

it("distinguishes discarded drafts from forgotten images and invalidates only confirmed deletions", async () => {
  request
    .mockResolvedValueOnce(new Response("photo"))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const listener = vi.fn();
  const stop = observeImage(image.id, listener);
  await settle();
  expect(listener).toHaveBeenCalledWith("blob:preview");
  await deleteImage("other");
  await expect(deleteImage(image.id, true)).rejects.toThrow(
    "vision.unavailable",
  );
  expect(listener).toHaveBeenCalledTimes(1);
  await deleteImage(image.id, true);
  expect(route(1)).toEqual({
    method: "DELETE",
    path: "/api/vision/images/other",
  });
  expect(route(3)).toEqual({
    method: "DELETE",
    path: "/api/vision/images/fixture?forget=true",
  });
  expect(listener).toHaveBeenLastCalledWith(null);
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  stop();
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:preview");
});

it("a late preview cannot resurrect a deleted image", async () => {
  let resolve!: (response: Response) => void;
  request
    .mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      }),
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const listener = vi.fn();
  const stop = observeImage(image.id, listener);
  await deleteImage(image.id, true);
  resolve(new Response("late"));
  await settle();
  expect(listener).toHaveBeenCalledExactlyOnceWith(null);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  stop();
});

it("keeps web audio lazy and cancels stale desktop clip requests", async () => {
  vi.mocked(desktop).mockReturnValue(false);
  expect(webVoiceSource("voice 1")).toBe("/api/chat/voice/voice%201");
  expect(request).not.toHaveBeenCalled();
  vi.mocked(desktop).mockReturnValue(true);
  expect(webVoiceSource("voice 1")).toBeNull();
  request
    .mockResolvedValueOnce(new Response("stale"))
    .mockResolvedValueOnce(new Response("current"));
  const listener = vi.fn();
  const stop = observeVoice("voice 1", listener);
  stop();
  expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
  const finish = observeVoice("voice 2", listener);
  await settle();
  expect(route(1)).toEqual({
    method: "GET",
    path: "/api/chat/voice/voice%202",
  });
  expect(listener).toHaveBeenCalledExactlyOnceWith("blob:preview");
  expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
  finish();
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:preview");
});
