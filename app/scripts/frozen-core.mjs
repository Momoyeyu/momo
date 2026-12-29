/** Exercise the real application bridge against frozen assets without a window.
 * The build machine provides the test runner. No test driver ships in the app. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { address, command } from "../contracts/commands.ts";
import { FrameDecoder, sendFrame } from "./driver-framing.ts";
import { NativeTransport } from "../frontend/src/services/nativeTransport.ts";

const [root, dataDir, mode] = process.argv.slice(2);
const bridge =
  process.env.MOMO_TEST_BRIDGE ??
  fileURLToPath(
    new URL(
      "../target/debug/examples/bridge" +
        (process.platform === "win32" ? ".exe" : ""),
      import.meta.url,
    ),
  );
const signal = AbortSignal.timeout(150_000);
const { promise: expired, reject } = Promise.withResolvers();
signal.addEventListener("abort", () => reject(signal.reason));
const child = spawn(bridge, [root, dataDir], {
  stdio: ["pipe", "pipe", "inherit"],
});
const exited = once(child, "exit");
let closing = false;
const { promise: readiness, resolve: ready } = Promise.withResolvers();
let receive;
const decoder = new FrameDecoder((header, body) => {
  if (header.type === "ready") ready(header);
  else if (header.type !== "event") receive?.({ ...header, body });
});
child.stdout.on("data", (block) => decoder.push(block));
child.stdin.on("error", reject);
exited.then(() => {
  if (!closing) reject(Error("Bridge stopped early"));
}, reject);

function attach() {
  return new NativeTransport(
    {
      postRuntime({ body, ...header }) {
        sendFrame(child.stdin, header, body);
      },
      onRuntimeReply(fn) {
        receive = fn;
        return () => {
          receive = undefined;
        };
      },
    },
    () => {
      if (!closing) reject(Error("Renderer disconnected"));
    },
  );
}

async function verifyPlugins(request) {
  const catalog = (await (await request("mods/official")).json()).mods;
  for (const id of ["momo.qq", "momo.minecraft"]) {
    const item = catalog.find((entry) => entry.id === id);
    assert.equal(
      item?.compatible,
      process.platform === "darwin" && process.arch === "arm64",
    );
  }

  const input = new FormData();
  const sample = new URL(
    "../docs/examples/evening-chimes.momomod",
    import.meta.url,
  );
  input.set("file", new Blob([await readFile(sample)]), "示例 模组.momomod");
  const pack = await (
    await request("mods", { method: "POST", body: input })
  ).json();
  assert.equal(pack.enabled, false);
  const name = "mods/" + pack.id;
  const headers = { "content-type": "application/json" };
  for (const enabled of [true, false]) {
    const change = await request(name, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ enabled }),
    });
    assert.equal((await change.json()).enabled, enabled);
  }
  await request(name, { method: "DELETE" });
  assert.deepEqual((await (await request("mods")).json()).mods, []);
  console.error(
    "PASS platform mod catalog and local content install, enable, disable and removal",
  );

  // A probe owns a separate plugin channel. Its server only speaks the two
  // discovery methods and records its process tree for an independent check.
  const directory = await mkdtemp(join(dataDir, "MCP 测试 "));
  const server = "local echo.mjs";
  try {
    await writeFile(
      join(directory, server),
      `
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      import { createInterface } from "node:readline";
      import assert from "node:assert/strict";
      assert.deepEqual(process.argv.slice(2), ["two words", "", "中文"]);
      const pids = [process.pid];
      if (process.platform !== "win32") {
        // The launcher can exit without closing a child it started.
        const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {stdio:"ignore"});
        helper.unref();
        pids.push(helper.pid);
      }
      writeFileSync("pids.json", JSON.stringify(pids), { flag: "wx" });
      for await (const line of createInterface({ input: process.stdin })) {
        const {id, method, params} = JSON.parse(line);
        if (id === undefined) continue;
        const result = method === "initialize"
          ? { protocolVersion: params.protocolVersion, capabilities: {tools:{}}, serverInfo: {name: "local", version:"1"} }
          : { tools: [{name:"echo", inputSchema:{type:"object"}}] };
        console.log(JSON.stringify({jsonrpc:"2.0", id, result}));
      }
    `,
    );
    const probe = await request("extensions/probe", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "fixture",
        transport: "stdio",
        command: process.execPath,
        args: [server, "two words", "", "中文"],
        cwd: directory,
      }),
    });
    assert.deepEqual(await probe.json(), { ok: true, tools: 1 });
    const pids = JSON.parse(
      await readFile(join(directory, "pids.json"), "utf8"),
    );
    assert.equal(pids.length, process.platform === "win32" ? 1 : 2);
    for (const pid of pids) {
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    console.error(
      "PASS packaged MCP stdio probe, Unicode cwd, arguments and owned exit",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function verifyUpgrade(request, reopened) {
  const state = await request("state");
  const { settings, avatarId } = await state.json();
  assert.equal(settings.general.lang, "ja");
  assert.equal(settings.general.sfxVolume, reopened ? 26 : 19);
  assert.equal(settings.tts.voice, "fixture.wav");
  assert.equal(settings.tts.prompt, "テスト");
  assert.equal(avatarId, "momo-k1");
  const history = await (await request("life/history")).json();
  assert.deepEqual(
    history.messages.map((line) => line.text),
    ["周六去哪？", "一起去看海。"],
  );
  const memories = await (await request("memories")).json();
  assert.equal(memories.length, 1);
  assert.equal(memories[0].content, "周六去看海");
  assert.equal(memories[0].pinned, true);
  if (!reopened) {
    await request("state", {
      method: "PATCH",
      headers: {
        "if-match": state.headers.get("x-momo-settings-revision"),
        "content-type": "application/json",
      },
      body: JSON.stringify({ general: { sfxVolume: 26 } }),
    });
  }
}

async function verify() {
  const transport = attach();
  const request = async (name, init) => {
    const response = await transport.request(
      address(init?.method ?? "GET", "/api/" + name),
      {
        ...init,
        signal,
      },
    );
    assert.ok(response.ok, name + " returned " + response.status);
    return response;
  };
  assert.deepEqual(await (await request("health")).json(), { ok: true });
  if (mode === "--upgrade" || mode === "--reopen") {
    await verifyUpgrade(request, mode === "--reopen");
    return;
  }
  assert.deepEqual(await (await request("memories")).json(), []);
  const state = await request("state");
  const revision = state.headers.get("x-momo-settings-revision");
  assert.ok(revision && Number.isSafeInteger(Number(revision)));
  const write = await request("state", {
    method: "PATCH",
    headers: { "if-match": revision, "content-type": "application/json" },
    body: JSON.stringify({ general: { lang: "zh", sfxVolume: 17 } }),
  });
  assert.equal(write.status, 204);
  assert.equal(
    (await (await request("state")).json()).settings.general.sfxVolume,
    17,
  );
  const file = new FormData();
  file.set("file", new Blob([new Uint8Array(750_000)]), "invalid.zip");
  const invalid = await transport.request(command("mods.install"), {
    body: file,
    signal,
  });
  assert.ok(
    [400, 422].includes(invalid.status),
    "Expected multipart validation, got " + invalid.status,
  );
  console.error(
    "PASS isolated worker, native settings and multi-frame multipart validation",
  );
  if (process.platform === "win32") {
    const activities = await (await request("extensions/activities")).json();
    for (const name of ["computer", "browser", "minecraft"]) {
      assert.equal(activities.supported[name], false);
      assert.equal(activities.enabled[name], false);
    }
    assert.ok(!activities.gameWindow);
    assert.equal(
      (await (await request("computer/access")).json()).available,
      false,
    );
    console.error("PASS Windows native desktop capabilities stay unavailable");
  }
  if (mode === "--transport-only") return;
  await verifyPlugins(request);
  if (mode === "--plugins-only") return;

  const content = "我们喜欢在夜晚一起看星星";
  const headers = { "content-type": "application/json" };
  const created = await request("memories", {
    method: "POST",
    headers,
    body: JSON.stringify({ content, pinned: true }),
  });
  const { id } = await created.json();
  const checkIndex = async (expected) => {
    let status;
    for (let retry = 0; retry < 120; retry++) {
      status = await (await request("resources/status")).json();
      if (["ready", "degraded"].includes(status.index.state)) break;
      await delay(500);
    }
    assert.equal(status.embedding.state, "loaded");
    assert.equal(status.index.state, "ready");
    assert.equal(status.index.total, expected);
    assert.equal(status.index.indexed, expected);
  };
  const memory = async () => (await request("memories")).json();
  assert.equal((await memory())[0].content, content);
  await checkIndex(1);
  const revised = "夜空を見よう — Friday at 8 点";
  await request("memories/" + id, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ content: revised }),
  });
  await checkIndex(1);
  const [row] = await memory();
  assert.equal(row.id, id);
  assert.equal(row.content, revised);
  assert.equal(row.pinned, true);
  await request("memories/" + id, { method: "DELETE" });
  assert.deepEqual(await memory(), []);
  await checkIndex(0);
  console.error("PASS frozen E5 inference, sqlite-vec reindex and deletion");
  await new Promise((resolve, reject) => {
    const mic = transport.microphone(
      (raw) => {
        const event = JSON.parse(raw);
        if (event.type === "ready") {
          mic.send(new Uint8Array(32_000));
          mic.finalize();
        } else if (event.type === "error") reject(Error("ASR error"));
        else if (event.type === "finalized") {
          resolve();
          mic.close();
        }
      },
      (code) => reject(Error("ASR closed before finalize: " + code)),
    );
  });
  console.error("PASS frozen SenseVoice/VAD session and silence finalization");
}

try {
  const core = await Promise.race([readiness, expired]);
  await Promise.race([verify(), expired]);
  const inputClosed = once(process.stdin, "end");
  process.stdin.resume();
  console.log(JSON.stringify({ pid: core.pid, verified: true }));
  await Promise.race([inputClosed, expired]);
} finally {
  closing = true;
  child.stdin.end();
  const [code] = await exited;
  assert.equal(code, 0, "desktop runtime shutdown");
}
