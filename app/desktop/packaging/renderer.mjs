// One immutable set of assets per frontend revision. Concurrent Rust builds
// keep reading the generation they selected even while Vite publishes another.
import { createHash } from "node:crypto";
import {
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

async function fingerprint(dir) {
  const files = new Map();
  for (const item of (await readdir(dir, { recursive: true })).sort()) {
    const name = item.replaceAll("\\", "/");
    const path = join(dir, item);
    const info = await lstat(path);
    if (info.isDirectory()) continue;
    if (!info.isFile()) throw Error("Invalid renderer entry: " + name);
    const hash = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
    files.set(name, hash);
  }
  if (!files.has("index.html") || !files.has("permission-guide.html"))
    throw Error("Incomplete desktop renderer");
  const id = createHash("sha256")
    .update(JSON.stringify([...files]))
    .digest("hex");
  return { id, files };
}

async function optionalFile(path) {
  return readFile(path, "utf8").catch((e) => {
    if (e.code !== "ENOENT") throw e;
    return "";
  });
}

export async function publishRenderer(root, scratch) {
  const incoming = join(scratch, "bundle");
  const { id, files } = await fingerprint(incoming);
  const manifest = join(root, "current", "id");
  const previous = await optionalFile(manifest);
  const destination = join(root, id);
  // Reuse large unchanged fonts, music and portraits across UI-only revisions.
  if (previous !== id && /^[0-9a-f]{64}$/.test(previous)) {
    const base = join(root, previous);
    const previousFiles = (await fingerprint(base)).files;
    for (const [name, digest] of files) {
      if (previousFiles.get(name) !== digest) continue;
      const source = join(base, name);
      const tmp = join(scratch, "link");
      try {
        await link(source, tmp);
      } catch (e) {
        if (
          ["ENOTSUP", "EPERM", "EXDEV", "EMLINK", "ENOSYS", "EINVAL"].includes(
            e.code,
          )
        )
          break;
        throw e;
      }
      await rename(tmp, join(incoming, name));
    }
  }
  try {
    await rename(incoming, destination);
  } catch (error) {
    // A matching generation might already exist, including from another build.
    if (!["ENOTEMPTY", "EEXIST", "EPERM", "EACCES"].includes(error.code))
      throw error;
    if ((await fingerprint(destination)).id !== id)
      throw Error(
        "Renderer cache mismatch. Clean app/target/renderer and rebuild.",
      );
  }
  if (previous !== id) {
    await mkdir(join(root, "current"), { recursive: true });
    const temp = join(scratch, "id");
    await writeFile(temp, id);
    await rename(temp, manifest);
  }
  return id;
}
