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

const {
  copyModels,
  microphoneUsage,
  normalizeResourceLinks,
  resourceNames,
  writeMacPrivacyStrings,
} = resources;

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
