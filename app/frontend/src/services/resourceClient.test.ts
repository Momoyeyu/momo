import { afterEach, expect, it, vi } from "vitest";
import { readModAsset } from "./resourceClient";

afterEach(() => vi.unstubAllGlobals());

it("uses the catalog's exact path and version on web", async () => {
  const fetch = vi.fn(async () => new Response("audio"));
  vi.stubGlobal("fetch", fetch);
  const path =
    "/api/mods/content.demo/assets/room/%E5%A4%9C%20%E7%A9%BA.mp3?v=1";
  expect(
    await (await readModAsset(path, new AbortController().signal)).text(),
  ).toBe("audio");
  expect(fetch).toHaveBeenCalledWith(
    path,
    expect.objectContaining({ method: "GET" }),
  );
});

it.each([
  "https://untrusted.invalid",
  "/api/state",
  "/api/mods/content.demo/assets/%2e%2e/file",
])("cannot use a mod resource URL to access %s", async (path) => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(
    readModAsset(path, new AbortController().signal),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
