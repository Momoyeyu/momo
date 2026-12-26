/** Exercise the real application bridge against frozen assets without a window.
 * The build machine provides the test runner. No test driver ships in the app. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { address, command } from "../contracts/commands.ts";
import { start } from "../core/runtime.ts";
import { NativeTransport } from "../frontend/src/services/nativeTransport.ts";

const [root, dataDir, mode] = process.argv.slice(2);
const { bindPluginPort } = await import(
  pathToFileURL(join(root, "plugin-host/src/core/utility.mjs")).href
);
function asMainPort(port) {
  return {
    on(event, handler) {
      port.addEventListener(event, handler);
    },
    once(event, handler) {
      port.addEventListener(event, handler, { once: true });
    },
    start() {
      port.start();
    },
    close() {
      port.close();
    },
    postMessage(frame) {
      port.postMessage(frame);
    },
  };
}

const plugins = new MessageChannel();
const stopPlugin = bindPluginPort(asMainPort(plugins.port1));
const renderer = new MessageChannel();
const signal = AbortSignal.timeout(150_000);
const { promise: expired, reject } = Promise.withResolvers();
signal.addEventListener("abort", () => reject(signal.reason));
const core = await start(
  {
    type: "init",
    root,
    dataDir,
    resourcesDir: join(root, "models"),
    command: join(
      root,
      "backend",
      process.platform === "win32" ? "momo-backend.exe" : "momo-backend",
    ),
  },
  asMainPort(plugins.port2),
  {
    postMessage(frame) {
      if (frame.type === "failed") reject(Error("Runtime failed"));
    },
  },
  signal,
);

function attach() {
  core.connect(asMainPort(renderer.port1));
  const port = renderer.port2;
  port.start();
  return new NativeTransport(
    {
      postRuntime: (frame) => port.postMessage(frame),
      onRuntimeReply(fn) {
        const listener = ({ data }) => {
          if (data.type !== "event") fn(data);
        };
        port.addEventListener("message", listener);
        return () => port.removeEventListener("message", listener);
      },
    },
    () => reject(Error("Renderer disconnected")),
  );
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
  await Promise.race([verify(), expired]);
  const inputClosed = once(process.stdin, "end");
  process.stdin.resume();
  console.log(JSON.stringify({ pid: core.pid, verified: true }));
  await Promise.race([inputClosed, expired]);
} finally {
  renderer.port2.close();
  try {
    await core.close();
  } finally {
    await stopPlugin();
  }
}
