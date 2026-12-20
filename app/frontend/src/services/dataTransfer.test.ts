import { webRequest } from "../../../contracts/commands";
import { afterEach, expect, it, vi } from "vitest";
import JSZip from "jszip";
vi.mock("../lib/idb", () => ({ allBlobs: vi.fn(), replaceBlobs: vi.fn() }));
vi.mock("./http", () => ({ apiFetch: vi.fn() }));
import { allBlobs, replaceBlobs } from "../lib/idb";
import { apiFetch } from "./http";
import { exportData, importData } from "./dataTransfer";
afterEach(() => vi.resetAllMocks());
async function fixture(): Promise<Blob> {
  const zip = new JSZip();
  const bytes = new TextEncoder().encode("SQLite fixture");
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  zip.file("momo.db", bytes);
  zip.file(
    "manifest.json",
    JSON.stringify({
      format: "momo-data",
      version: 1,
      files: { "momo.db": { size: bytes.length, sha256: digest } },
    }),
  );
  return zip.generateAsync({ type: "blob" });
}
it("round-trips IndexedDB model ZIPs with versioned manifest and hashes", async () => {
  vi.mocked(allBlobs).mockResolvedValue({
    custom: new Blob(["model zip bytes"]),
    "custom:thumb": new Blob(["derived thumbnail"]),
  });
  vi.mocked(apiFetch).mockResolvedValue(new Response(await fixture()));
  const backup = await exportData();
  const archive = await JSZip.loadAsync(await backup.arrayBuffer());
  expect(await archive.file("avatars/custom.zip")!.async("text")).toBe(
    "model zip bytes",
  );
  // The backend accepts only manifest-listed files, including no generated directories.
  expect(Object.keys(archive.files).sort()).toEqual([
    "avatars/custom.zip",
    "manifest.json",
    "momo.db",
  ]);
  const manifest = JSON.parse(
    await archive.file("manifest.json")!.async("text"),
  );
  expect(manifest.files["avatars/custom.zip"].sha256).toHaveLength(64);
  expect(Object.keys(manifest.files)).toEqual([
    "momo.db",
    "avatars/custom.zip",
  ]);
  vi.mocked(apiFetch).mockResolvedValue(new Response("{}"));
  const file = new File([backup], "backup.zip");
  await importData(file);
  const routed = vi.mocked(apiFetch).mock.calls.map(([target, init]) => {
    if (typeof target === "string") throw new Error("Expected a named command");
    expect(init?.method).toBeUndefined();
    return webRequest(target);
  });
  expect(routed).toEqual([
    { method: "GET", path: "/api/data/export" },
    { method: "POST", path: "/api/data/validate" },
    { method: "POST", path: "/api/data/import" },
  ]);
  expect(vi.mocked(apiFetch).mock.calls[1][1]?.body).toBe(file);
  expect(vi.mocked(apiFetch).mock.calls[2][1]?.body).toBe(file);
  const restored = vi.mocked(replaceBlobs).mock.calls[0][0];
  expect(await restored.custom.text()).toBe("model zip bytes");
});
it("restores prior model transaction if backend import fails", async () => {
  const previous = {
    previous: new Blob(["old"]),
    "previous:thumb": new Blob(["old thumbnail"]),
  };
  vi.mocked(allBlobs).mockResolvedValue(previous);
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(new Response("{}"))
    .mockRejectedValueOnce(new Error("Import failed"));
  const data = await fixture();
  await expect(importData(new File([data], "backup.zip"))).rejects.toThrow(
    "Import failed",
  );
  expect(replaceBlobs).toHaveBeenLastCalledWith(previous);
});
it("does not open or change browser model storage after server validation rejection", async () => {
  vi.mocked(apiFetch).mockRejectedValue(new Error("Invalid archive"));
  await expect(importData(new File(["invalid"], "backup.zip"))).rejects.toThrow(
    "Invalid archive",
  );
  expect(allBlobs).not.toHaveBeenCalled();
  expect(replaceBlobs).not.toHaveBeenCalled();
});

it("passes a complete built-in-only ZIP through without decoding or re-encoding it", async () => {
  const backup = await fixture();
  vi.mocked(allBlobs).mockResolvedValue({
    "stale:thumb": new Blob(["generated"]),
  });
  const incoming = new Response(backup, {
    headers: {
      "content-type": "application/zip",
      "content-length": String(backup.size),
    },
  });
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(incoming)
    .mockResolvedValueOnce(Response.json({ ok: true, verifiedAvatars: [] }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  const read = vi.spyOn(JSZip, "loadAsync");
  try {
    const result = await exportData();
    expect(await result.arrayBuffer()).toEqual(await backup.arrayBuffer());
    await importData(new File([result], "builtin.zip"));
    expect(read).not.toHaveBeenCalled();
    expect(replaceBlobs).toHaveBeenCalledWith({});
  } finally {
    read.mockRestore();
  }
});

it("rejects an incomplete backend stream instead of offering a truncated backup", async () => {
  vi.mocked(allBlobs).mockResolvedValue({});
  vi.mocked(apiFetch).mockResolvedValue(
    new Response("abc", {
      headers: { "content-type": "application/zip", "content-length": "456" },
    }),
  );
  await expect(exportData()).rejects.toThrow("Invalid backup length");
});

it("checks avatar hashes against the worker inventory before any browser write", async () => {
  vi.mocked(allBlobs).mockResolvedValue({ custom: new Blob(["fixture"]) });
  vi.mocked(apiFetch).mockResolvedValueOnce(new Response(await fixture()));
  const backup = await exportData();
  const original = new File([backup], "avatar.zip");
  const name = "avatars/custom.zip";
  vi.mocked(apiFetch).mockResolvedValueOnce(
    Response.json({
      ok: true,
      verifiedAvatars: [{ name, size: 7, sha256: "altered" }],
    }),
  );
  await expect(importData(original)).rejects.toThrow(
    "Mismatched avatar inventory",
  );
  expect(replaceBlobs).not.toHaveBeenCalled();
  const archive = await JSZip.loadAsync(await backup.arrayBuffer());
  const manifest = JSON.parse(
    await archive.file("manifest.json")!.async("string"),
  );
  vi.mocked(apiFetch)
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        verifiedAvatars: [{ name, ...manifest.files[name] }],
      }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true }));
  await importData(original);
  expect(await vi.mocked(replaceBlobs).mock.calls[0][0].custom.text()).toBe(
    "fixture",
  );
});

it("drops only the expired meeting after successful import, before the page reloads", async () => {
  const storage = new Map([
    ["momo.meeting-owner.v1", JSON.stringify({ clientId: "old", leaseId: "replaced" })],
    ["unrelated", "kept"],
  ]);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    removeItem: (key: string) => storage.delete(key),
  });
  try {
    const file = new File([await fixture()], "session.zip");
    vi.mocked(allBlobs).mockResolvedValue({});
    const valid = () => Response.json({ ok: true, verifiedAvatars: [] });
    vi.mocked(apiFetch)
      .mockResolvedValueOnce(valid())
      .mockRejectedValueOnce(new Error("Import refused"))
      .mockResolvedValueOnce(valid())
      .mockResolvedValueOnce(Response.json({ ok: true }));
    await expect(importData(file)).rejects.toThrow("Import refused");
    expect(storage.has("momo.meeting-owner.v1")).toBe(true);
    await importData(file);
    expect([...storage.entries()]).toEqual([["unrelated", "kept"]]);
  } finally {
    vi.unstubAllGlobals();
  }
});
