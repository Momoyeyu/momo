import { command } from "../../../contracts/commands";
import { loadArchive } from "../lib/archive";
import { allBlobs, replaceBlobs } from "../lib/idb";
import { apiFetch } from "./http";
import { resetMeetingClient } from "./meetingClient";
const LIMIT = 512 * 1024 * 1024;
type Manifest = {
  format: string;
  version: number;
  files: Record<string, { size: number; sha256: string }>;
};
async function hash(data: Uint8Array<ArrayBuffer>): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}
export async function exportData(): Promise<Blob> {
  const originals = Object.entries(await allBlobs()).filter(
    ([id]) => !id.endsWith(":thumb"),
  );
  const response = await apiFetch(command("archive.export"));
  // With only the built-in avatar the backend ZIP is already complete. No
  // JavaScript copies of the database, manifest or audio are needed.
  if (
    !originals.length &&
    response.headers.get("content-type") === "application/zip"
  ) {
    const file = await response.blob();
    const length = response.headers.get("content-length");
    if (
      !file.size ||
      file.size > LIMIT ||
      (length !== null && file.size !== Number(length))
    )
      throw Error("Invalid backup length");
    return file;
  }
  const zip = await loadArchive(await response.arrayBuffer());
  const manifest: Manifest = JSON.parse(
    await zip.file("manifest.json")!.async("string"),
  );
  for (const [id, blob] of originals) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id))
      throw new Error("Invalid model identifier");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const name = `avatars/${id}.zip`;
    zip.file(name, bytes, { createFolders: false });
    manifest.files[name] = { size: bytes.length, sha256: await hash(bytes) };
  }
  const manifestJson = JSON.stringify(manifest);
  const size = Object.values(manifest.files).reduce(
    (sum, entry) => sum + entry.size,
    0,
  );
  if (
    Object.keys(manifest.files).length >= 2048 ||
    size + new TextEncoder().encode(manifestJson).length > LIMIT
  )
    throw new Error("Archive exceeds size limit");
  zip.file("manifest.json", manifestJson);
  const output = await zip.generateAsync({
    type: "blob",
    compression: "DEFLATE",
  });
  if (output.size > LIMIT) throw new Error("Archive exceeds size limit");
  return output;
}

type VerifiedEntry = { name: string; size: number; sha256: string };

async function extractModels(file: File, verified?: VerifiedEntry[]) {
  if (verified?.length === 0) return {};
  const zip = await loadArchive(file);
  const metadata = zip.file("manifest.json");
  if (!metadata) throw new Error("Missing archive manifest");
  const manifest: Manifest = JSON.parse(await metadata.async("string"));
  const names = Object.keys(zip.files).filter(
    (name) => !zip.files[name].dir && name !== "manifest.json",
  );
  if (
    manifest.format !== "momo-data" ||
    manifest.version !== 1 ||
    names.length > 2048 ||
    names.length !== Object.keys(manifest.files).length ||
    Object.values(manifest.files).reduce((n, f) => n + f.size, 0) > LIMIT
  )
    throw new Error("Unsupported archive");
  const models: Record<string, Blob> = Object.create(null);
  const checked =
    verified && new Map(verified.map((item) => [item.name, item]));
  if (
    verified &&
    checked &&
    (checked.size !== verified.length ||
      checked.size !==
        names.filter((name) => name.startsWith("avatars/")).length)
  )
    throw Error("Invalid avatar inventory");
  for (const name of names) {
    const expected = manifest.files[name];
    if (
      !expected ||
      name.includes("..") ||
      name.includes("\\") ||
      name.startsWith("/") ||
      !Number.isSafeInteger(expected.size) ||
      expected.size < 0 ||
      expected.size > LIMIT
    )
      throw new Error("Invalid archive path");
    const avatar = name.startsWith("avatars/");
    if (checked) {
      if (!avatar) continue; // Already hashed in the worker and checked again during the swap.
      const entry = checked.get(name);
      if (entry?.sha256 !== expected.sha256 || entry?.size !== expected.size)
        throw Error("Mismatched avatar inventory");
    }
    const bytes = await zip.file(name)!.async("uint8array");
    if (
      bytes.length !== expected.size ||
      (await hash(bytes as Uint8Array<ArrayBuffer>)) !== expected.sha256
    )
      throw new Error("Archive integrity check failed");
    if (avatar) {
      const match = /^avatars\/([a-zA-Z0-9_-]{1,128})\.zip$/.exec(name);
      if (!match) throw new Error("Invalid model identifier");
      models[match[1]] = new Blob([bytes as Uint8Array<ArrayBuffer>]);
    }
  }
  return models;
}

export async function importData(file: File): Promise<void> {
  if (file.size > LIMIT) throw new Error("Archive exceeds size limit");
  const response = await apiFetch(command("archive.validate"), { body: file });
  const { verifiedAvatars } = (await response.json()) as {
    verifiedAvatars?: VerifiedEntry[];
  };
  if (verifiedAvatars !== undefined && !Array.isArray(verifiedAvatars))
    throw Error("Invalid avatar inventory");
  const models = await extractModels(file, verifiedAvatars);
  // IDB commits first; backend stages and rolls back independently on failure.
  const previous = await allBlobs();
  await replaceBlobs(models);
  try {
    await apiFetch(command("archive.import"), { body: file });
  } catch (error) {
    await replaceBlobs(previous);
    throw error;
  }
  // The server retired the pre-import lease. A settings reload must not
  // enter the restored profile or retry ownership with the old credential.
  resetMeetingClient();
}
