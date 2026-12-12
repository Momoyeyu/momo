import assert from "node:assert/strict";
import { test } from "node:test";
import { DesktopRuntime } from "../main/runtime.ts";

const connection = {
  transport: "message-port" as const,
  instanceId: "fixture",
};

test("startup retries only after reaping the failed backend", async () => {
  const events: string[] = [];
  let attempts = 0;
  const runtime = new DesktopRuntime({
    createBackend: () => {
      const id = ++attempts;
      return {
        async start() {
          events.push("start " + id);
          if (id === 1) throw Error("first attempt failed");
          return connection;
        },
        async stop() {
          events.push("stop " + id);
        },
      };
    },
    active: () => true,
    async present() {
      events.push("present");
    },
    async retry() {
      events.push("retry");
      return true;
    },
    failed: () => assert.fail("unexpected process failure"),
  });
  await assert.rejects(runtime.connect(), /Backend unavailable/);
  await runtime.open();
  assert.deepEqual(events, [
    "start 1",
    "stop 1",
    "retry",
    "start 2",
    "present",
  ]);
  assert.equal(runtime.current, connection);
  await runtime.stop();
  assert.equal(runtime.current, undefined);
  assert.equal(runtime.ownsBackend, false);
});

test("an obsolete window load cannot stop a recovered backend", async () => {
  let attempts = 0;
  let rejectFirst!: (error: Error) => void;
  let opened!: () => void;
  const firstPresent = new Promise<void>((resolve) => {
    opened = resolve;
  });
  const oldLoad = new Promise<void>((_, reject) => {
    rejectFirst = reject;
  });
  const stops: number[] = [];
  const runtime = new DesktopRuntime({
    createBackend: () => {
      const id = ++attempts;
      return {
        async start() {
          return { ...connection, instanceId: String(id) };
        },
        async stop() {
          stops.push(id);
        },
      };
    },
    active: () => true,
    async present() {
      if (attempts === 1) {
        opened();
        await oldLoad;
      }
    },
    retry: () => assert.fail("Obsolete startup must not enter retry"),
    failed: () => assert.fail("unexpected process failure"),
  });

  const original = runtime.open();
  await firstPresent;
  await runtime.stop();
  await runtime.open();
  rejectFirst(new Error("renderer lost"));
  await original;
  assert.deepEqual(stops, [1]);
  assert.equal(runtime.current?.instanceId, "2");
  await runtime.stop();
});

test("late readiness or load failure cannot restore a connection while its process exits", async () => {
  for (const duringLoad of [true, false]) {
    let releaseStop!: () => void;
    let continueLaunch!: () => void;
    let launchBlocked!: () => void;
    let rejectLoad!: (error: Error) => void;
    const gate = new Promise<void>((resolve) => {
      launchBlocked = resolve;
    });
    const firstStart = new Promise<void>((resolve) => {
      continueLaunch = resolve;
    });
    const firstLoad = new Promise<void>((_, reject) => {
      rejectLoad = reject;
    });
    const childExit = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    let starts = 0;
    let stops = 0;
    const runtime = new DesktopRuntime({
      createBackend: () => {
        const id = ++starts;
        return {
          async start() {
            if (id === 1 && !duringLoad) {
              launchBlocked();
              await firstStart;
            }
            return { ...connection, instanceId: String(id) };
          },
          async stop() {
            stops++;
            if (id === 1) await childExit;
          },
        };
      },
      active: () => true,
      async present() {
        if (starts === 1 && duringLoad) {
          launchBlocked();
          await firstLoad;
        }
      },
      retry: () =>
        assert.fail("A retired startup must not open a retry dialog"),
      failed: () => assert.fail("unexpected backend failure"),
    });
    const initial = runtime.open();
    await gate;
    const stopping = runtime.stop();
    assert.equal(runtime.stop(), stopping);
    if (duringLoad) rejectLoad(Error("old renderer was destroyed"));
    else continueLaunch();
    await initial;
    await assert.rejects(runtime.connect(), /Backend unavailable/);
    assert.equal(runtime.current, undefined);
    assert.equal(runtime.ownsBackend, true);
    assert.equal(stops, 1);
    const recovered = runtime.open();
    releaseStop();
    await stopping;
    await recovered;
    assert.equal(
      await runtime.connect().then((connection) => connection.instanceId),
      "2",
    );
    assert.equal(starts, 2);
    await runtime.stop();
  }
});

test("a failure notification loses authority when its backend is replaced", async () => {
  const handlers: (() => void)[] = [];
  const failedChecks: (() => boolean)[] = [];
  const runtime = new DesktopRuntime({
    createBackend(onFailure) {
      handlers.push(onFailure);
      return {
        async start() {
          return connection;
        },
        async stop() {},
      };
    },
    active: () => true,
    async present() {},
    retry: () => assert.fail("Unexpected retry"),
    failed: (isCurrent) => failedChecks.push(isCurrent),
  });
  await runtime.open();
  handlers[0]!();
  assert.equal(failedChecks[0]!(), true);
  await runtime.stop();
  await runtime.open();
  assert.equal(failedChecks[0]!(), false);
  handlers[0]!();
  assert.equal(failedChecks.length, 1);
  assert.equal(runtime.current, connection);
  await runtime.stop();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("static page may render first, but the document receives only its own ready connection", async () => {
  const ready = deferred<typeof connection>();
  const loaded = deferred<void>();
  const runtime = new DesktopRuntime({
    active: () => true,
    createBackend: () => ({ start: () => ready.promise, stop: async () => {} }),
    loadWindow: async () => loaded.resolve(),
    present: async () => {},
    retry: () => assert.fail(),
    failed: () => assert.fail(),
  });
  const started = runtime.open();
  await loaded.promise;
  const connecting = runtime.connect();
  assert.equal(runtime.current, undefined);
  ready.resolve(connection);
  assert.equal(await connecting, connection);
  await started;
  assert.equal(runtime.current, connection);
  await runtime.stop();
});

test("a port request made before recovery cannot migrate to a replacement process", async () => {
  const ready = deferred<typeof connection>();
  const loaded = deferred<void>();
  const runtime = new DesktopRuntime({
    active: () => true,
    createBackend: () => ({ start: () => ready.promise, stop: async () => {} }),
    loadWindow: async () => loaded.resolve(),
    present: async () => assert.fail(),
    retry: () => assert.fail(),
    failed: () => assert.fail(),
  });
  const started = runtime.open();
  await loaded.promise;
  const connecting = runtime.connect();
  await runtime.stop();
  ready.resolve(connection);
  await assert.rejects(connecting, /Backend unavailable/);
  await started;
});
