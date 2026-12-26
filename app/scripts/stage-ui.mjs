import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { publishRenderer } from "../desktop/packaging/renderer.mjs";
import inventory from "../desktop/packaging/runtime-files.cjs";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const root = join(app, "target", "renderer");
await mkdir(root, { recursive: true });
const scratch = await mkdtemp(join(root, ".build-"));
const source = join(scratch, "source");
const destination = join(scratch, "bundle");
const run = (...args) =>
  execFileSync(process.execPath, args, { cwd: app, stdio: "inherit" });

try {
  process.env.MOMO_DESKTOP_BUILD = "1";
  run("scripts/frontend.mjs", "build", "--outDir", source);
  await mkdir(destination, { recursive: true });
  await cp(source, destination, {
    recursive: true,
    filter(path) {
      const name = relative(source, path).replaceAll("\\", "/");
      return inventory.includeRendererAsset(name);
    },
  });
  run("scripts/python.mjs", "package-audio.py", source, destination);
  const audio = join(destination, "audio");
  // Keep the renderer and mod URL contract. The decoder inspects the FLAC bytes.
  const manifest = JSON.parse(
    await readFile(join(audio, "manifest.json"), "utf8"),
  );
  for (const { file } of Object.values(manifest.sfx)) {
    await rename(
      join(audio, basename(file, ".wav") + ".flac"),
      join(audio, file),
    );
  }
  await cp(
    join(app, "desktop", "assets", "icon.png"),
    join(destination, "app-icon.png"),
  );

  console.log("Desktop renderer:", await publishRenderer(root, scratch));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
