import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  symlink,
  readlink,
  readdir,
  readFile,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import resources from "../packaging/resources.cjs";
import { publishRenderer } from "../packaging/renderer.mjs";

test("parallel staging preserves each complete renderer and never publishes failed input", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "momo-renderer-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stage = async (html: string, guide = true) => {
    const work = await mkdtemp(path.join(root, ".build-"));
    const content = path.join(work, "bundle");
    await mkdir(content);
    await writeFile(path.join(content, "index.html"), html);
    if (guide)
      await writeFile(path.join(content, "permission-guide.html"), "guide");
    return publishRenderer(root, work);
  };
  const current = () => readFile(path.join(root, "current", "id"), "utf8");
  const original = await stage("one");
  assert.equal(await stage("one"), original);
  const [next, same] = await Promise.all([stage("two"), stage("two")]);
  assert.equal(next, same);
  assert.notEqual(next, original);
  await assert.rejects(stage("bad", false), /Incomplete desktop renderer/);
  assert.equal(await current(), next);
  for (const [id, page] of [
    [original, "one"],
    [next, "two"],
  ]) {
    assert.equal(
      await readFile(path.join(root, id, "index.html"), "utf8"),
      page,
    );
    assert.equal(
      await readFile(path.join(root, id, "permission-guide.html"), "utf8"),
      "guide",
    );
  }
});

const {
  copyModels,
  microphoneUsage,
  normalizeResourceLinks,
  resourceNames,
  writeMacPrivacyStrings,
} = resources;

test("all bundles carry the project license and separate third-party terms", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "momo-notices-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await resources.copyNotices(root);
  assert.deepEqual(
    await readFile(path.join(root, "LICENSE.md")),
    await readFile(new URL("../../../LICENSE.md", import.meta.url)),
  );
  const text = await readFile(
    path.join(root, "THIRD_PARTY_NOTICES.md"),
    "utf8",
  );
  const fonts = [...text.matchAll(/\]\((licenses\/fonts\/[^)]+)\)/g)];
  assert.equal(fonts.length, 3);
  for (const [, file] of fonts) {
    assert.deepEqual(
      await readFile(path.join(root, file)),
      await readFile(
        new URL(
          "../../frontend/public/fonts/" + path.basename(file),
          import.meta.url,
        ),
      ),
    );
  }
  assert.match(text, /models\/asr\/licenses\/FunASR-MODEL-LICENSE/);
  assert.doesNotMatch(text, /\]\(app\//);
  const renderer = await readFile(
    path.join(root, "licenses/RENDERER-NOTICES.txt"),
    "utf8",
  );
  for (const name of [
    "@momoyeyu/momo-ui@",
    "react@",
    "jszip@",
    "isarray@",
    "scheduler@",
  ])
    assert.ok(renderer.includes(name));
  // A package can ship a license and a separate notice. Both must survive
  // flattening into the offline renderer text without a node_modules lookup.
  const ui = new URL(
    "../../frontend/node_modules/@momoyeyu/momo-ui/",
    import.meta.url,
  );
  for (const file of ["LICENSE", "NOTICE.md"]) {
    assert.ok(
      renderer.includes((await readFile(new URL(file, ui), "utf8")).trim()),
      file,
    );
  }
  await assert.rejects(resources.verifyNotices(root), { code: "ENOENT" });
  const notices = await readFile(path.join(root, "RUST-NOTICES.txt"), "utf8");
  assert.match(notices, /LICENSE\.md/);
  assert.match(notices, /https:\/\/crates\.io\/crates\/tauri\//);
  assert.doesNotMatch(notices, /^ +momo-(sdk|runtime|desktop) /m);
});

test("Windows setup contains only staged runtime files and never selects the driver build", async () => {
  for (const loader of [true, false]) {
    const { bundle } = resources.windowsInstallerConfig(
      "momo-win32-x64",
      loader,
    );
    const names = ["resources", "vcruntime140.dll", "vcruntime140_1.dll"];
    if (loader) names.push("WebView2Loader.dll");
    assert.deepEqual(Object.values(bundle.resources), names);
    for (const name of names)
      assert.equal(bundle.resources["../out/momo-win32-x64/" + name], name);
  }
  assert.throws(() =>
    resources.windowsInstallerConfig("momo-win32-x64-test", true),
  );
  const config = JSON.parse(
    await readFile(new URL("../../src-tauri/tauri.conf.json", import.meta.url)),
  );
  assert.equal(config.bundle.windows.nsis.installMode, "currentUser");
  assert.equal(config.bundle.windows.allowDowngrades, false);
});

test("macOS microphone permission follows the system language before launch", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "momo-privacy-"));
  try {
    await mkdir(path.join(root, "ja.lproj"));
    await writeMacPrivacyStrings(root);
    const message = async (locale: string) => {
      const content = await readFile(
        path.join(root, locale + ".lproj", "InfoPlist.strings"),
        "utf8",
      );
      const match = /^"NSMicrophoneUsageDescription" = (".*");\n$/.exec(
        content,
      );
      assert.ok(match);
      return JSON.parse(match[1]) as string;
    };
    assert.equal(await message("en"), microphoneUsage);
    assert.equal(await message("en_GB"), microphoneUsage);
    assert.match(await message("ja"), /音声入力.*マイク/);
    assert.match(await message("zh-Hans"), /语音输入.*麦克风/);
    assert.match(await message("zh-Hant"), /語音輸入.*麥克風/);
    assert.equal(await message("zh_CN"), await message("zh-Hans"));
    assert.equal(await message("zh_TW"), await message("zh-Hant"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the bundle lists the licensed worker directories explicitly", () => {
  assert.deepEqual([...resourceNames].sort(), [
    "backend",
    "harness",
    "helpers",
    "models",
    "node",
    "plugin-host",
  ]);
});

test("packaged libraries remain readable after the build inputs are removed", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "momo-links-"));
  const source = path.join(temp, "source"),
    target = path.join(temp, "installed");
  try {
    for (const root of [source, target]) {
      await mkdir(path.join(root, "backend/PIL"), { recursive: true });
      await writeFile(path.join(root, "backend/PIL/lib.dylib"), "library");
    }
    await symlink(
      path.join(source, "backend/PIL/lib.dylib"),
      path.join(target, "backend/lib.dylib"),
    );
    await normalizeResourceLinks(source, target);
    assert.equal(
      await readlink(path.join(target, "backend/lib.dylib")),
      path.join("PIL", "lib.dylib"),
    );
    await rm(source, { recursive: true });
    assert.equal(
      await readFile(path.join(target, "backend/lib.dylib"), "utf8"),
      "library",
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
test("packaging refuses a resource link escaping its resource closure", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "momo-links-"));
  try {
    await mkdir(path.join(temp, "target/backend"), { recursive: true });
    await symlink(
      "/usr/lib/libSystem.B.dylib",
      path.join(temp, "target/backend/external"),
    );
    await assert.rejects(
      normalizeResourceLinks(
        path.join(temp, "source"),
        path.join(temp, "target"),
      ),
      /outside/,
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("QQ framework link chains relocate before final validation", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "momo-links-"));
  const source = path.join(temp, "source"),
    target = path.join(temp, "target");
  try {
    for (const root of [source, target]) {
      await mkdir(path.join(root, "models/Versions/A"), { recursive: true });
      await writeFile(
        path.join(root, "models/Versions/A/library"),
        "QQ library",
      );
    }
    await symlink(
      path.join(source, "models/Versions/Current/library"),
      path.join(target, "models/Library"),
    );
    await symlink(
      path.join(source, "models/Versions/A"),
      path.join(target, "models/Versions/Current"),
    );
    await normalizeResourceLinks(source, target);
    await rm(source, { recursive: true });
    assert.equal(
      await readFile(path.join(target, "models/Library"), "utf8"),
      "QQ library",
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("stale renderer files cannot be included with the model resources", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "momo-models-"));
  const source = path.join(temp, "source");
  const destination = path.join(temp, "installed");
  try {
    const expected = ["asr", "embedding", "resource-manifest.json"];
    for (const name of ["asr", "embedding", "live2d"]) {
      await mkdir(path.join(source, "models", name), { recursive: true });
    }
    await writeFile(path.join(source, "models/resource-manifest.json"), "{}");
    await copyModels(source, destination);
    assert.deepEqual(
      (await readdir(path.join(destination, "models"))).sort(),
      expected,
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
