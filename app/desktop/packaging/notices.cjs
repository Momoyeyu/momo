// Only the renderer's production dependency graph ships. Walk installed,
// locked packages rather than guessing paths inside a particular pnpm store.
const fs = require("node:fs/promises");
const { createRequire } = require("node:module");
const path = require("node:path");
const app = path.resolve(__dirname, "../..");
const repo = path.dirname(app);
const version = require("../../package.json").version;
const fonts = ["notosanssc-OFL.txt", "notosansjp-OFL.txt", "nunito-OFL.txt"];

async function rendererNotices() {
  const seen = new Map();
  async function visit(dir, root = false) {
    const manifest = path.join(dir, "package.json");
    const pkg = JSON.parse(await fs.readFile(manifest, "utf8"));
    const name = pkg.name + "@" + pkg.version;
    if (seen.has(name)) return;
    if (!root) {
      const texts = [];
      for (const file of (await fs.readdir(dir)).sort()) {
        if (/^(licen[cs]e|notice|copying)\b/i.test(file))
          texts.push(await fs.readFile(path.join(dir, file), "utf8"));
      }
      if (name === "isarray@1.0.0" && !texts.length) {
        const license = (
          await fs.readFile(path.join(dir, "README.md"), "utf8")
        ).split("## License")[1];
        if (license?.includes("Copyright")) texts.push(license.trim());
      }
      if (!texts.length) throw Error("Missing renderer license for " + name);
      seen.set(name, texts.join("\n\n"));
    }
    const locate = createRequire(manifest);
    for (const dep of Object.keys(pkg.dependencies ?? {}).sort()) {
      const paths = locate.resolve.paths(dep + "/package.json");
      let dependency;
      for (const parent of paths) {
        const candidate = path.join(parent, dep);
        try {
          await fs.access(path.join(candidate, "package.json"));
          dependency = await fs.realpath(candidate);
          break;
        } catch (e) {
          if (e.code !== "ENOENT") throw e;
        }
      }
      if (!dependency) throw Error("Unresolved renderer package " + dep);
      await visit(dependency);
    }
  }
  await visit(path.join(app, "frontend"), true);
  return Array.from(seen, ([name, text]) => name + "\n\n" + text).join(
    "\n\n" + "-".repeat(60) + "\n\n",
  );
}

function linkFor(file) {
  if (file === "LICENSE.md" || file.startsWith("https://")) return file;
  if (file === "app/desktop/notices/RUST-NOTICES.txt")
    return "RUST-NOTICES.txt";
  if (file === "app/backend/resources/asr/licenses/python-pinyin-LICENSE")
    return "backend/_internal/licenses/python-pinyin-LICENSE";
  if (file.startsWith("app/backend/resources/voices/"))
    return "backend/_internal/resources/voices/" + path.posix.basename(file);
  if (/^app\/backend\/resources\/(asr|embedding)\//.test(file))
    return file.replace("app/backend/resources/", "models/");
  if (fonts.some((name) => file === "app/frontend/public/fonts/" + name))
    return "licenses/fonts/" + path.posix.basename(file);
  const page = file.endsWith("/") ? "tree" : "blob";
  return (
    "https://github.com/Momoyeyu/momo/" + page + "/v" + version + "/" + file
  );
}

async function copyNotices(destination) {
  const licenses = path.join(destination, "licenses");
  await fs.mkdir(path.join(licenses, "fonts"), { recursive: true });
  for (const name of fonts)
    await fs.copyFile(
      path.join(app, "frontend/public/fonts", name),
      path.join(licenses, "fonts", name),
    );
  await fs.copyFile(
    path.join(repo, "LICENSE.md"),
    path.join(destination, "LICENSE.md"),
  );
  await fs.copyFile(
    path.join(app, "desktop/notices/RUST-NOTICES.txt"),
    path.join(destination, "RUST-NOTICES.txt"),
  );
  const source = await fs.readFile(
    path.join(repo, "THIRD_PARTY_NOTICES.md"),
    "utf8",
  );
  const notice = source.replace(
    /\]\(([^)]+)\)/g,
    (_, file) => "](" + linkFor(file) + ")",
  );
  await fs.writeFile(path.join(destination, "THIRD_PARTY_NOTICES.md"), notice);
  await fs.writeFile(
    path.join(licenses, "RENDERER-NOTICES.txt"),
    await rendererNotices(),
  );
}

async function verifyNotices(destination) {
  const contents = await fs.readFile(
    path.join(destination, "THIRD_PARTY_NOTICES.md"),
    "utf8",
  );
  const files = [
    "LICENSE.md",
    "RUST-NOTICES.txt",
    "licenses/RENDERER-NOTICES.txt",
    "backend/licenses/PYTHON-NOTICES.txt",
    "node/LICENSE",
    "harness/licenses/pi",
    "plugin-host/licenses/mcp.txt",
  ];
  for (const [, file] of contents.matchAll(/\]\(([^)]+)\)/g)) {
    if (!file.startsWith("https://")) files.push(file);
  }
  for (const file of files) {
    const stat = await fs.stat(path.join(destination, file));
    if (!stat.isFile() || !stat.size)
      throw Error("Missing bundled notice or source record: " + file);
  }
}
module.exports = { copyNotices, verifyNotices };
