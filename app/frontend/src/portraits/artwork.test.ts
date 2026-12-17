import { afterEach, expect, it, vi } from "vitest";
import { applyModChange, type InstalledMod } from "../services/mods";
import { watchArtwork } from "./artwork";

const id = "test.paper";
const path = "portraits/k2/thumb.webp";
function version(number: number): InstalledMod {
  return {
    id, name: "Paper", kind: "content", enabled: true, source: "local",
    version: "1.0." + number, platforms: ["*"],
    resources: [{type: "portrait", path, url: "/api/mods/" + id + "/assets/" + path + "?v=" + number}],
  };
}

class Thumb {
  naturalWidth = 156;
  naturalHeight = 156;
  removeAttribute() {}
  async decode() {}
}

afterEach(() => {
  applyModChange(id, null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("ignores a late successful decode, revoking its object URL and the new one on release", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const changed = vi.fn();
  const fetch = vi.fn(async () => new Response("test"));
  vi.stubGlobal("fetch", fetch);
  let resume!: () => void;
  const held = new Promise<void>(resolve => {resume = resolve;});
  vi.stubGlobal("Image", Thumb);
  const decode = vi.spyOn(Thumb.prototype, "decode").mockReturnValueOnce(held);
  const release = watchArtwork("momo-k2", "thumb", changed);
  try {
    applyModChange(id, version(1));
    await vi.waitFor(() => expect(decode).toHaveBeenCalledOnce());
    applyModChange(id, version(2));
    await vi.waitFor(() => expect(changed.mock.lastCall?.[0]).toBeInstanceOf(Thumb));
    const latest = changed.mock.lastCall![0];
    resume();
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledOnce());
    expect(revoke).not.toHaveBeenCalledWith(latest.src);
    expect(changed.mock.calls.map(([img]) => img)).toEqual([null, latest]);
    applyModChange(id, version(2));
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    resume();
    release();
  }
  expect(revoke).toHaveBeenCalledTimes(2);
  applyModChange(id, version(3));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("falls back to the original, retries a failed asset on catalog refresh and withdraws it synchronously", async () => {
  const changed = vi.fn();
  vi.stubGlobal("Image", Thumb);
  const fetch = vi.fn(async () => new Response("test")).mockResolvedValueOnce(new Response(null, {status: 404}));
  vi.stubGlobal("fetch", fetch);
  const release = watchArtwork("momo-k2", "thumb", changed);
  try {
    applyModChange(id, version(1));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    expect(changed).not.toHaveBeenCalled();
    applyModChange(id, version(1));
    await vi.waitFor(() => expect(changed.mock.lastCall?.[0]).toBeInstanceOf(Thumb));
    applyModChange(id, {...version(1), enabled: false});
    expect(changed.mock.lastCall).toEqual([null]);
  } finally {
    release();
  }
});
