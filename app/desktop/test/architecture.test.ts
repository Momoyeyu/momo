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
import {
  checkArchitecture,
  rustBoundaries,
} from "../../scripts/check-architecture.mjs";

test("the SDK stays standalone and the runtime does not import a window framework", () => {
  const crate = (name: string, ...deps: string[]) => ({
    name,
    dependencies: deps.map((name) => ({ name })),
  });
  assert.deepEqual(
    rustBoundaries([
      crate("momo-sdk", "serde"),
      crate("momo-runtime", "momo-sdk"),
      crate("momo-desktop", "momo-runtime", "momo-sdk", "tauri"),
    ]),
    [],
  );
  const errors = rustBoundaries([
    crate("momo-sdk", "momo-runtime", "tauri-build"),
    crate("momo-runtime", "tauri-plugin-dialog", "wry"),
    crate("momo-desktop", "momo-runtime"),
  ]).join("\n");
  for (const dependency of [
    "momo-runtime",
    "tauri-build",
    "tauri-plugin-dialog",
    "wry",
  ])
    assert.match(errors, new RegExp("imports " + dependency));
});
import inventory from "../packaging/runtime-files.cjs";

function project(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(path.join(tmpdir(), "momo-boundary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of [
    "contracts",
    "frontend/src",
    "harness/src",
    "plugin-host/src",
  ])
    mkdirSync(path.join(root, name), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

async function check(root: string): Promise<string> {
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

test("frontend code only reaches Tauri through explicit adapters", async (t) => {
  const root = project(t, {
    "frontend/tsconfig.json": JSON.stringify({
      compilerOptions: { paths: { "@priv/*": ["../harness/src/*"] } },
    }),
    "frontend/src/view.ts":
      'import type {Key} from "@priv/state/key.js"; import {invoke} from "@tauri-apps/api/core";',
    "frontend/src/services/tauriBridge.ts":
      'import {invoke} from "@tauri-apps/api/core";',
    "harness/src/state/key.ts": "export type Key = string;",
    "contracts/data.ts": 'import {listen} from "@tauri-apps/api/event"',
  });
  const errors = await check(root);
  assert.match(
    errors,
    /view\.ts crosses a process boundary into harness\/src\/state\/key\.ts/,
  );
  assert.match(errors, /view\.ts bypasses the desktop bridge/);
  assert.match(errors, /data\.ts bypasses the desktop bridge/);
  assert.doesNotMatch(errors, /tauriBridge\.ts bypasses/);
});

test("runtime cycles include literal dynamic imports, CommonJS aliases and re-exports", async (t) => {
  const errors = await check(
    project(t, {
      "frontend/src/links/a.cts": 'export * from "./b.js";',
      "frontend/src/links/b.ts": 'const load = () => import("./c.mjs");',
      "frontend/src/links/c.mts": 'import a = require("./a.cjs");',
      "frontend/src/shadow/one.js": 'import "./two";',
      "frontend/src/shadow/two.d.ts": "export interface Document {}",
      "frontend/src/shadow/two.js": 'import "./one.js";',
    }),
  );
  assert.match(errors, /Runtime cycle:/);
  for (const name of ["a.cts", "b.ts", "c.mts"])
    assert.ok(errors.includes("frontend/src/links/" + name), errors);
  assert.match(errors, /frontend\/src\/shadow\/two\.js/);
});

test("type-only edges and external vendor sources do not invent runtime cycles", async (t) => {
  const errors = await check(
    project(t, {
      "frontend/src/entry.ts": 'import "./links";',
      "frontend/src/links/index.ts":
        'import {type T} from "./shape.js"; export type {T}; export {type Y} from "./shape.js";',
      "frontend/src/links/shape.ts":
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

test("renderer excludes source maps, fixtures, legacy models and web-only mixes", () => {
  for (const name of [
    "index.html",
    "assets/app.js",
    "audio/title.flac",
    "permission-guide.html",
  ]) {
    assert.ok(inventory.includeRendererAsset(name), name);
  }
  for (const name of [
    "live2d",
    "live2d/core.js",
    "assets/main.js.map",
    "test/sample.js",
    "audio/listen.html",
    "audio/demo-ost.mp3",
    "audio/demo.wav",
  ]) {
    assert.ok(!inventory.includeRendererAsset(name), name);
  }
});

test("desktop limits events and title bar gestures to the main local window", () => {
  const config = JSON.parse(
    readFileSync(
      new URL("../../src-tauri/tauri.conf.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(config.identifier, "dev.momo.electron");
  const { csp, capabilities } = config.app.security;
  assert.doesNotMatch(csp, /127\.0\.0\.1|https?:\/\/\*|unsafe-eval/);
  assert.match(csp, /frame-src 'none'/);
  assert.deepEqual(capabilities, [
    {
      identifier: "main-events",
      windows: ["main"],
      permissions: ["core:event:allow-listen", "core:event:allow-unlisten"],
    },
    {
      identifier: "main-titlebar",
      windows: ["main"],
      permissions: [
        "core:window:allow-start-dragging",
        "core:window:allow-internal-toggle-maximize",
      ],
    },
  ]);
});
