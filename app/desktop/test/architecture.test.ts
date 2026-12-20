import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const {
  packageIgnore,
} = require("../../../desktop/packaging/runtime-files.cjs");
const gate = pathToFileURL(
  path.resolve(__dirname, "../../../scripts/check-architecture.mjs"),
).href;

function project(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), "momo-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [
    "desktop/main",
    "desktop/preload",
    "core",
    "contracts",
    "frontend/src",
    "harness/src",
    "plugin-host/src",
  ])
    mkdirSync(path.join(root, name), { recursive: true });
  for (const [name, content] of Object.entries({
    "desktop/contracts.ts": "",
    ...files,
  })) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

async function check(root: string): Promise<string> {
  const { checkArchitecture } = await import(gate);
  return checkArchitecture(root).errors.join("\n");
}

test("renderer and shared contracts reject Node, Electron, and hidden module loads", async (t) => {
  const root = project(t, {
    "frontend/tsconfig.json": JSON.stringify({
      compilerOptions: { paths: { "@node/*": ["node:*"] } },
    }),
    "frontend/src/a.ts": [
      'import { readFile as read } from "fs/promises";',
      'import child = require("child_process");',
      'const load = () => import("worker_threads");',
      'process.getBuiltinModule("path");',
      'module.require("node:crypto");',
      'const loadNode = require; loadNode("http2");',
      'export * from "@node/os";',
      "const dynamic = import(packageName);",
    ].join("\n"),
    "contracts/types.d.mts": 'export type File = import("fs").Stats;',
    "frontend/src/view.jsx": 'export * from "electron/renderer";',
  });
  const errors = await check(root);
  for (const name of [
    "fs/promises",
    "child_process",
    "worker_threads",
    "path",
    "node:crypto",
    "http2",
    "electron/renderer",
  ]) {
    assert.ok(errors.includes("privileged package " + name), errors);
  }
  assert.match(
    errors,
    /contracts\/types\.d\.mts reaches privileged package fs/,
  );
  assert.match(errors, /nonliteral module specifier/);
  assert.match(errors, /privileged alias @node\/os/);
});

test("paths, JS extension substitutions and private directory indexes preserve process and domain boundaries", async (t) => {
  const root = project(t, {
    "frontend/tsconfig.json": JSON.stringify({
      compilerOptions: { paths: { "@priv/*": ["../core/*"] } },
    }),
    "frontend/src/view.ts": 'import type { Key } from "@priv/state/key.js";',
    "core/state/key.ts": "export type Key = string;",
    "core/state/private/index.ts": "export const secret = 1;",
    "core/state/index.ts": 'export { secret } from "./private/index.js";',
    "core/entry.ts":
      'import "./state/index.js"; import("./state/private/index.js?raw");',
    "core/output/index.ts": 'export * from "../state/key.js";',
    "core/output/late.ts": 'const load = () => import("../state/" + name);',
    "desktop/main/app.ts": "",
    "desktop/preload/start.ts": 'module.require("../main/app.js");',
  });
  const errors = await check(root);
  assert.match(
    errors,
    /view\.ts crosses a process boundary into core\/state\/key\.ts/,
  );
  assert.match(
    errors,
    /core\/entry\.ts bypasses the domain API of core\/state\/private\/index\.ts/,
  );
  assert.match(
    errors,
    /core\/output\/index\.ts bypasses the domain API of core\/state\/key\.ts/,
  );
  assert.match(
    errors,
    /core\/output\/late\.ts uses a nonliteral module specifier/,
  );
  assert.match(
    errors,
    /crosses a desktop boundary into desktop\/main\/app\.ts/,
  );
  assert.doesNotMatch(errors, /bypasses the domain API of core\/state\/index/);
});

test("runtime cycles include literal dynamic imports, CommonJS aliases and re-exports", async (t) => {
  const errors = await check(
    project(t, {
      "core/links/a.cts": 'export * from "./b.js";',
      "core/links/b.ts": 'const load = () => import("./c.mjs");',
      "core/links/c.mts": 'import a = require("./a.cjs");',
      "core/shadow/one.js": 'import "./two";',
      "core/shadow/two.d.ts": "export interface Document {}",
      "core/shadow/two.js": 'import "./one.js";',
    }),
  );
  assert.match(errors, /Runtime cycle:/);
  for (const name of ["a.cts", "b.ts", "c.mts"])
    assert.ok(errors.includes("core/links/" + name), errors);
  assert.match(errors, /core\/shadow\/two\.js/);
});

test("type-only edges and external vendor sources do not invent runtime cycles", async (t) => {
  const errors = await check(
    project(t, {
      "core/entry.ts": 'import "./links";',
      "core/links/index.ts":
        'import {type T} from "./shape.js"; export type {T}; export {type Y} from "./shape.js";',
      "core/links/shape.ts":
        'import "./index.js"; export type T = string; export type Y = number;',
      "frontend/src/index.ts": 'import "react"; import "./style.css";',
      "frontend/src/style.css": "body {}",
      "frontend/src/index.test.ts": 'import "node:fs";',
      "harness/src/main.ts": 'import "../vendor/pi/index.js";',
      "harness/vendor/pi/index.ts": 'import "../../src/main.ts";',
      "plugin-host/src/entry.mjs":
        'import "@modelcontextprotocol/sdk/client/index.js";',
    }),
  );
  assert.equal(errors, "");
});

test("the installer accepts only desktop outputs backed by production source", (t) => {
  const root = project(t, {
    "core/entry.ts": "",
    "core/state/index.ts": "",
    "core/state/test/fixture.ts": "",
    "core/state/config.test.ts": "",
    "contracts/commands.ts": "",
    "contracts/response.d.ts": "",
    "desktop/main/index.ts": "",
    "desktop/preload/index.ts": "",
  });
  const skip = packageIgnore(root);
  for (const name of [
    "",
    "/package.json",
    "/.desktop",
    "/.desktop/core/state",
    "/.desktop/core/entry.js",
    "/.desktop/core/state/index.js",
    "/.desktop/contracts/commands.js",
    "/.desktop/desktop/contracts.js",
    "/.desktop/desktop/main/index.js",
    "/.desktop/desktop/preload/index.js",
    "/frontend/dist/assets/app.js",
    "/frontend/dist/audio/title.flac",
    "/desktop/assets/icon.png",
    "/desktop/permission-guide/index.html",
  ])
    assert.equal(skip(name), false, name);
  for (const name of [
    "/.desktop/core/removed.js",
    "/.desktop/core/entry.js.map",
    "/.desktop/core/state/config.test.js",
    "/.desktop/core/state/test/fixture.js",
    "/.desktop/contracts/response.js",
    "/.desktop/main/index.js",
    "/.desktop/desktop/main/old.js",
    "/desktop/main/index.ts",
    "/migration/web-source.json",
    "/frontend/dist/live2d",
    "/frontend/dist/live2d/live2dcubismcore.min.js",
    "/frontend/dist/audio/demo.wav",
    "/frontend/dist/audio/listen.html",
    "/frontend/dist/audio/demo-ost.mp3",
  ])
    assert.equal(skip(name), true, name);
});

test("the compiled main, both preloads and the application utility retain their full local dependency graph", () => {
  const root = path.resolve(__dirname, "../../..");
  const skip = packageIgnore(root);
  const manifest = JSON.parse(
    readFileSync(path.join(root, "package.json"), "utf8"),
  );
  const entries = new Set<string>([
    manifest.main,
    ".desktop/desktop/preload/index.js",
    ".desktop/desktop/preload/permission-guide.js",
    ".desktop/core/entry.js",
  ]);
  for (const name of entries) {
    const file = path.resolve(root, name);
    assert.equal(skip("/" + name), false, name);
    for (const [, dependency] of readFileSync(file, "utf8").matchAll(
      /\b(?:require|import)\(["'](\.[^"']+)["']\)/g,
    )) {
      const resolved = require.resolve(
        path.resolve(path.dirname(file), dependency),
      );
      entries.add(path.relative(root, resolved).split(path.sep).join("/"));
    }
  }
  assert.ok(entries.has(".desktop/contracts/commands.js"));
});
