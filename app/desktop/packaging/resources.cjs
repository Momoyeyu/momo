const fs = require("node:fs/promises");
const path = require("node:path");

// The microphone prompt is owned by macOS. Its language can differ from
// the in-game menu, including before the renderer has loaded its settings.
const microphoneUsage = "momo uses your microphone when you start voice input.";
exports.microphoneUsage = microphoneUsage;

exports.writeMacPrivacyStrings = async function writeMacPrivacyStrings(
  resources,
) {
  const simplified = "开启语音输入时，momo 会使用麦克风听你说话。";
  const traditional = "開啟語音輸入時，momo 會使用麥克風聽你說話。";
  const translations = {
    en: microphoneUsage,
    en_GB: microphoneUsage,
    ja: "音声入力を開始すると、momo がマイクを使ってあなたの声を聞き取ります。",
    zh_CN: simplified,
    zh_TW: traditional,
    "zh-Hans": simplified,
    "zh-Hant": traditional,
  };
  for (const [locale, text] of Object.entries(translations)) {
    const folder = path.join(resources, locale + ".lproj");
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(
      path.join(folder, "InfoPlist.strings"),
      `"NSMicrophoneUsageDescription" = ${JSON.stringify(text)};\n`,
    );
  }
};

// Ship only the two model families understood by the resource manifest.
// Old build products in a developer checkout must never reach a release.
async function copyModels(sourceRoot, destinationRoot) {
  for (const name of ["asr", "embedding", "resource-manifest.json"]) {
    await fs.cp(
      path.join(sourceRoot, "models", name),
      path.join(destinationRoot, "models", name),
      { recursive: true },
    );
  }
}
exports.copyModels = copyModels;

const notices = require("./notices.cjs");
exports.copyNotices = notices.copyNotices;
exports.verifyNotices = notices.verifyNotices;

exports.windowsInstallerConfig = function windowsInstallerConfig(name, loader) {
  if (name !== "momo-win32-x64") throw Error("Expected release Windows x64");
  // Tauri resolves these from src-tauri. A directory mapping preserves
  // relative paths inside the frozen backend, unlike a recursive glob.
  const files = ["resources", "vcruntime140.dll", "vcruntime140_1.dll"];
  if (loader) files.push("WebView2Loader.dll");
  return {
    bundle: {
      licenseFile: "../../LICENSE.md",
      resources: Object.fromEntries(
        files.map((file) => [`../out/${name}/${file}`, file]),
      ),
    },
  };
};

const resourceNames = [
  "backend",
  "models",
  "node",
  "plugin-host",
  "harness",
  "helpers",
];

async function normalizeResourceLinks(sourceRoot, destinationRoot) {
  sourceRoot = path.resolve(sourceRoot);
  destinationRoot = await fs.realpath(destinationRoot);
  const links = [];
  async function visit(directory) {
    for (const item of await fs.readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, item.name);
      if (item.isDirectory()) await visit(file);
      else if (item.isSymbolicLink()) {
        const link = await fs.readlink(file);
        let target = path.resolve(directory, link);
        if (path.isAbsolute(link) && link.startsWith(sourceRoot + path.sep))
          target = path.join(destinationRoot, path.relative(sourceRoot, link));
        if (!target.startsWith(destinationRoot + path.sep))
          throw Error("Resource link points outside the installation");
        if (path.isAbsolute(link)) {
          await fs.unlink(file);
          await fs.symlink(path.relative(directory, target), file);
        }
        links.push(file);
      }
    }
  }
  for (const name of resourceNames) {
    const directory = path.join(destinationRoot, name);
    if (await fs.stat(directory).catch(() => null)) await visit(directory);
  }
  for (const file of links) {
    const resolved = await fs.realpath(file);
    if (!resolved.startsWith(destinationRoot + path.sep))
      throw Error("Resource link resolves outside the installation");
  }
}
exports.resourceNames = resourceNames;
exports.normalizeResourceLinks = normalizeResourceLinks;
