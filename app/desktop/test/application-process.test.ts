import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

class Core extends EventEmitter {
  readonly messages: string[] = [];
  kills = 0;
  brokenStop = false;

  postMessage({ type }: { type: string }) {
    this.messages.push(type);
    if (type === "stop") {
      if (this.brokenStop) throw Error("private transport failure");
      this.emit("exit", 0);
    }
  }

  kill() {
    this.kills++;
    this.emit("exit", 1);
  }

  ready() {
    this.emit("message", { type: "ready", instanceId: "fixed" });
  }
}

function fixture(brokenLaunch = false) {
  const core = new Core();
  const state = {
    stopped: 0,
    failures: 0,
    pluginDied: () => {},
  };
  // Exercise the compiled supervisor without loading or downloading Electron.
  const api = {} as typeof import("../main/application-process.ts");
  const filename = path.join(__dirname, "../main/application-process.js");
  runInNewContext(readFileSync(filename, "utf8"), {
    exports: api,
    __dirname: path.dirname(filename),
    setTimeout,
    clearTimeout,
    console,
    process: { env: {} },
    require(name: string) {
      if (name === "electron") {
        return {
          utilityProcess: {
            fork() {
              if (brokenLaunch) throw Error("private execution path");
              return core;
            },
          },
        };
      }
      if (name === "./plugin-process.js") {
        return {
          launchPluginHost(_entry: string, died: () => void) {
            state.pluginDied = died;
            return {
              port: {},
              stop: async () => {
                state.stopped++;
              },
            };
          },
        };
      }
      return require(name);
    },
  });
  const session = new api.ApplicationProcess({
    root: "/fixture",
    command: "fixture",
    dataDir: "/fixture/data",
    resourcesDir: "/fixture/resources",
    onFailure: () => {
      state.failures++;
    },
  });
  return { core, session, state };
}

for (const source of ["plugin", "core", "worker"]) {
  test(
    source + " failure reaps the sibling before any UI acknowledgement",
    async () => {
      const { core, session, state } = fixture();
      const starting = session.start();
      core.ready();
      await starting;
      core.emit("message", { type: "locale", lang: "zh" });
      if (source === "plugin") state.pluginDied();
      else if (source === "core") core.emit("exit", 3);
      else core.emit("message", { type: "failed" });
      // Messages already in flight and duplicate failures cannot revive this owner.
      core.ready();
      core.emit("message", { type: "locale", lang: "ja" });
      state.pluginDied();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(state.failures, 1);
      assert.equal(state.stopped, 1);
      assert.equal(session.language, "zh");
      assert.equal(
        core.messages.filter((type) => type === "stop").length,
        source === "core" ? 0 : 1,
      );
      assert.throws(
        () => session.connect({} as Electron.WebFrameMain),
        /unavailable/,
      );
      await assert.rejects(session.start(), /stopped/);
      await session.stop();
      assert.equal(state.stopped, 1);
    },
  );
}

test("quitting before readiness rejects the pending start and ignores late readiness", async () => {
  const { core, session, state } = fixture();
  const startup = assert.rejects(session.start(), /cancelled/);
  const stopping = session.stop();
  assert.equal(session.stop(), stopping);
  core.ready();
  await Promise.all([startup, stopping]);
  assert.equal(state.stopped, 1);
  assert.equal(state.failures, 0);
});

test("broken stop pipe kills only the owned core and still stops plugins", async () => {
  const { core, session, state } = fixture();
  core.brokenStop = true;
  const startup = session.start();
  state.pluginDied();
  await assert.rejects(startup, /Plugin host stopped/);
  await session.stop();
  assert.equal(core.kills, 1);
  assert.equal(state.stopped, 1);
  assert.equal(state.failures, 0);
});

test("synchronous launch errors are sanitized", async () => {
  const { session } = fixture(true);
  await assert.rejects(session.start(), {
    message: "Could not launch application processes",
  });
  await session.stop();
});
