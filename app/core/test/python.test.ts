import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess, {
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { PythonWorker } from "../transport/python.ts";

function fixture(
  mode: string,
  receive: (message: unknown) => void = () => {},
  onFailure?: () => void,
) {
  const script = `
    const mode=${JSON.stringify(mode)};
    if(mode==='hang') process.on('SIGTERM',()=>{});
    if(mode==='exit') process.exit(9);
    if(mode==='dependency'||mode==='dll') {
      console.error((mode==='dll'?'DLL load failed while importing extension':'Library not loaded')+': private-path token='+process.env.MOMO_DESKTOP_TOKEN);
      process.exit(1)
    }
    const ready={type:'ready', nonce:process.env.MOMO_DESKTOP_NONCE,pid:process.pid};
    if(mode==='forged') ready.nonce='wrong';
    if(mode!=='timeout') {
      const header=Buffer.from(JSON.stringify(ready));
      const prefix=Buffer.alloc(8);
      prefix.writeUInt32BE(header.length);
      process.stdout.write(Buffer.concat([prefix,header]));
    }
    if(mode==='dies') setTimeout(()=>process.exit(8),50);
    process.stdin.resume();
    process.stdin.on('data',()=>{if(mode!=='hang')process.exit(0)});
    setInterval(()=>{},1000);
  `;
  return new PythonWorker(
    {
      command: process.execPath,
      args: ["-e", script, "--"],
      dataDir: "/tmp",
      resourcesDir: "/tmp",
      startupTimeoutMs: mode === "timeout" ? 150 : 3000,
      shutdownTimeoutMs: 100,
      onFailure,
    },
    receive,
  );
}
test("concurrent runtime requests share one owned backend and stop reclaims it", async () => {
  const backend = fixture("ready");
  try {
    const first = backend.start();
    assert.equal(first, backend.start());
    await first;
    const pid = backend.pid!;
    await backend.stop();
    assert.throws(() => process.kill(pid, 0));
  } finally {
    await backend.stop();
  }
});
for (const mode of ["forged", "timeout", "exit"])
  test(`rejects ${mode} readiness and reclaims the child`, async () => {
    const backend = fixture(mode);
    await assert.rejects(backend.start(), /Backend/);
    assert.equal(backend.pid, undefined);
  });
test("hung child is killed within the bounded shutdown deadline", async () => {
  const backend = fixture("hang");
  await backend.start();
  const pid = backend.pid!;
  const start = Date.now();
  await backend.stop();
  assert.ok(Date.now() - start < 2000);
  assert.throws(() => process.kill(pid, 0));
});
test("stopping an idle instance does not prevent cleanup after a later start", async () => {
  const backend = fixture("ready");
  await backend.stop();
  await backend.start();
  const pid = backend.pid!;
  try {
    await backend.stop();
    assert.throws(() => process.kill(pid, 0));
  } finally {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
  }
});

test("startup diagnostics identify missing dependencies without leaking stderr", async () => {
  for (const mode of ["dependency", "dll"]) {
    await assert.rejects(fixture(mode).start(), {
      message: "Backend dependency missing; reinstall the application.",
    });
  }
});

test(
  "an unexpected exit never respawns on a renderer retry",
  { timeout: 5000 },
  async (t) => {
    const spawn = t.mock.method(childProcess, "spawn");
    let notifyFailure!: () => void;
    const failure = new Promise<void>((resolve) => {
      notifyFailure = resolve;
    });
    const backend = fixture("dies", undefined, notifyFailure);
    try {
      await backend.start();
      await failure;
      await backend.stop();
      await assert.rejects(backend.start(), /restart/);
      assert.equal(backend.pid, undefined);
      assert.equal(spawn.mock.callCount(), 1);
    } finally {
      await backend.stop();
    }
  },
);

test("quit during startup cannot accept late readiness or accidentally restart", async () => {
  const messages: unknown[] = [];
  const backend = fixture("ready", (message) => messages.push(message));
  const startup = assert.rejects(backend.start(), /cancelled/);
  const stopping = backend.stop();
  assert.equal(backend.stop(), stopping);
  await assert.rejects(backend.start(), /stopping/);
  await Promise.all([startup, stopping]);
  assert.equal(backend.pid, undefined);
  assert.deepEqual(messages, []);
});

test("a synchronous shutdown write failure still reclaims the owned process", async (t) => {
  const backend = fixture("hang");
  await backend.start();
  const pid = backend.pid!;
  t.mock.method(backend, "send", () => {
    throw Error("private pipe diagnostics");
  });
  await backend.stop();
  assert.equal(backend.pid, undefined);
  assert.throws(() => process.kill(pid, 0));
});

test("late pipe data and failures from an old child cannot reach a replacement", async (t) => {
  const spawn = t.mock.method(childProcess, "spawn");
  const received: unknown[] = [];
  let failures = 0;
  const backend = fixture(
    "ready",
    (frame) => received.push(frame),
    () => failures++,
  );
  try {
    await backend.start();
    const retired = spawn.mock.calls[0]
      .result as ChildProcessWithoutNullStreams;
    await backend.stop();
    await backend.start();
    const active = backend.pid;
    received.length = 0;
    const payload = Buffer.from(
      JSON.stringify({ type: "call", method: "settings.patch" }),
    );
    const prefix = Buffer.alloc(8);
    prefix.writeUInt32BE(payload.length);
    retired.stdout.emit("data", Buffer.concat([prefix, payload]));
    retired.stdin.emit("error", Error("retired worker pipe"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(received, []);
    assert.equal(failures, 0);
    assert.equal(backend.pid, active);
  } finally {
    await backend.stop();
  }
});

for (const mode of [
  "exit",
  "error",
  "timeout",
  "throw",
  "missingRoot",
  "exited",
]) {
  test(
    "Windows teardown respects the owned child's lifetime: " + mode,
    async () => {
      let fallback = 0;
      const api = {} as typeof import("../transport/python.ts");
      const child = Object.assign(new EventEmitter(), {
        pid: 123,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        kill: () => {
          fallback++;
          return child.emit("exit", 1);
        },
      });
      const tasks: string[][] = [];
      runInNewContext(
        readFileSync(path.join(__dirname, "../transport/python.js"), "utf8"),
        {
          exports: api,
          setTimeout,
          clearTimeout,
          console,
          process: {
            env: mode === "missingRoot" ? {} : { SystemRoot: "C:\\Windows" },
            platform: "win32",
          },
          require(name: string) {
            if (name === "./framing.js")
              return require("../transport/framing.js");
            if (name !== "node:child_process") return require(name);
            return {
              spawn(command: string, args: string[], options: object) {
                if (command === "fixture") return child;
                tasks.push([command, ...args, JSON.stringify(options)]);
                if (mode === "throw") throw new Error("helper unavailable");
                const task = new EventEmitter();
                setImmediate(() => {
                  if (mode === "exited") {
                    Object.assign(child, { exitCode: 0 });
                    child.emit("exit", 0);
                  }
                  if (mode === "error")
                    task.emit("error", Error("unavailable"));
                  else if (mode === "timeout")
                    task.emit("exit", null, "SIGTERM");
                  else task.emit("exit", 1);
                });
                return task;
              },
            };
          },
        },
      );
      const backend = new api.PythonWorker(
        {
          command: "fixture",
          resourcesDir: "",
          dataDir: "",
          shutdownTimeoutMs: 5,
        },
        () => {},
      );
      const starting = assert.rejects(backend.start(), /cancelled/);
      await Promise.all([starting, backend.stop()]);
      assert.deepEqual(
        tasks,
        mode === "missingRoot"
          ? []
          : [
              [
                "C:\\Windows\\System32\\taskkill.exe",
                "/PID",
                "123",
                "/T",
                "/F",
                JSON.stringify({
                  windowsHide: true,
                  stdio: "ignore",
                  timeout: 2000,
                }),
              ],
            ],
      );
      assert.equal(fallback, mode === "exited" ? 0 : 1);
      assert.equal(backend.pid, undefined);
    },
  );
}
