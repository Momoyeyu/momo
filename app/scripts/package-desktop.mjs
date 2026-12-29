// Assemble only explicitly prepared data and runtime directories. The Rust
// executable embeds the WebView assets, including the lossless audio library.
import { execFileSync } from "node:child_process";
import {
  cp,
  copyFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import resources from "../desktop/packaging/resources.cjs";

const app = fileURLToPath(new URL("../", import.meta.url));
const input = join(app, "resources");
const mac = process.platform === "darwin";
const windows = process.platform === "win32";
const target = join(app, "target", "release");
const output = join(app, "out");
const folder = "momo-" + process.platform + "-" + process.arch;
const run = (file, ...args) =>
  execFileSync(file, args, { cwd: app, stdio: "inherit" });
const node = (...args) => run(process.execPath, ...args);
const testing = process.argv.includes("--native-e2e");

for (const name of resources.resourceNames) {
  const dir = join(input, name);
  if (!existsSync(dir) || !(await stat(dir)).isDirectory())
    throw Error("Missing runtime resource: " + name);
}
const flags = mac ? ["--bundles", "app"] : ["--no-bundle"];
if (testing) flags.push("--features", "native-e2e");
node(
  "node_modules/@tauri-apps/cli/tauri.js",
  "build",
  "--ci",
  ...flags,
  "--",
  "--locked",
  "--timings",
);
await mkdir(output, { recursive: true });
const stage = await mkdtemp(join(output, ".staging-"));
const product = join(stage, "product");
const bundle = join(product, "momo.app");
const destination = mac
  ? join(bundle, "Contents/Resources")
  : join(product, "resources");
const name = folder + (testing ? "-test" : "");
const artifact = join(output, name);

try {
  await mkdir(product);
  if (mac)
    await cp(join(target, "bundle/macos/momo.app"), bundle, {
      recursive: true,
      verbatimSymlinks: true,
    });
  else {
    const exe = windows ? "momo.exe" : "momo";
    await copyFile(join(target, exe), join(product, exe));
  }
  await mkdir(destination, { recursive: true });
  await resources.copyNotices(destination);
  for (const item of resources.resourceNames) {
    if (item === "models") await resources.copyModels(input, destination);
    else
      await cp(join(input, item), join(destination, item), {
        recursive: true,
        verbatimSymlinks: true,
      });
  }
  await resources.normalizeResourceLinks(input, destination);
  await resources.verifyNotices(destination);
  if (mac) {
    await resources.writeMacPrivacyStrings(destination);
    const args = [
      "-arch",
      process.arch === "x64" ? "x86_64" : "arm64",
      "-mmacosx-version-min=14.0",
      "-fobjc-arc",
      "-Os",
      "-framework",
      "AppKit",
      "-framework",
      "CoreGraphics",
      "desktop/macos/permission-settings-frame.m",
      "-o",
      join(destination, "helpers/momo-permission-settings-frame"),
    ];
    const developer = execFileSync("xcode-select", ["-p"], {
      encoding: "utf8",
    }).trim();
    const sdk = join(developer, "SDKs/MacOSX.sdk");
    if (existsSync(sdk)) args.unshift("-isysroot", sdk);
    run("/usr/bin/clang", ...args);
    if (process.env.CSC_NAME === "-")
      run("/usr/bin/codesign", "--force", "--sign", "-", bundle);
    else node("scripts/sign-local-macos.cjs", bundle);
  }
  if (windows) {
    // The GNU WebView2 bindings link this DLL dynamically. MSVC uses
    // the static loader when available.
    const loader = join(target, "WebView2Loader.dll");
    if (existsSync(loader))
      await copyFile(loader, join(product, "WebView2Loader.dll"));
    for (const file of ["vcruntime140.dll", "vcruntime140_1.dll"]) {
      await copyFile(
        join(destination, "backend/_internal", file),
        join(product, file),
      );
    }
    node("scripts/python.mjs", "audit-windows.py", destination, "--installed");
  }
  const previous = join(stage, "previous");
  if (existsSync(artifact)) await rename(artifact, previous);
  try {
    await rename(product, artifact);
  } catch (error) {
    if (existsSync(previous)) await rename(previous, artifact);
    throw error;
  }
  if (!testing) {
    if (mac) {
      // Keep the terms visible on the mounted disk as well as in the signed app.
      await copyFile(join(app, "../LICENSE.md"), join(artifact, "LICENSE.md"));
      run(
        "/usr/bin/ditto",
        "-c",
        "-k",
        "--keepParent",
        join(artifact, "momo.app"),
        join(output, name + ".zip"),
      );
      run(
        "/usr/bin/hdiutil",
        "create",
        "-quiet",
        "-ov",
        "-format",
        "UDZO",
        "-volname",
        "momo",
        "-srcfolder",
        artifact,
        join(output, name + ".dmg"),
      );
    } else {
      node("scripts/python.mjs", "archive-desktop.py", artifact);
      if (windows) {
        // Bundle the exact audited ZIP inputs. Never harvest an old build,
        // test driver, or user profile from another directory in out/.
        const config = resources.windowsInstallerConfig(
          name,
          existsSync(join(artifact, "WebView2Loader.dll")),
        );
        node(
          "node_modules/@tauri-apps/cli/tauri.js",
          "bundle",
          "--ci",
          "--bundles",
          "nsis",
          "--config",
          JSON.stringify(config),
        );
      }
    }
  }
  console.log("Desktop bundle:", artifact);
} finally {
  await rm(stage, { recursive: true, force: true });
}
