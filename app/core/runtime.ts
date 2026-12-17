/** Application process. Window ownership and native plugin execution live outside this process. */
import { join } from "node:path";
import { createWorkers } from "./workers.ts";
import { createApplication } from "./application.ts";
import { DocumentChannel, PythonWorker } from "./transport/index.ts";
import type { Notification, ReplyFrame } from "../contracts/runtime";
import type { WorkerRequest } from "../contracts/workers";
import type { PhoneChange } from "../contracts/phone";

interface Init {
  type: "init";
  root: string;
  command: string;
  dataDir: string;
  resourcesDir: string;
  args?: string[];
}

type WorkerMessage =
  | WorkerRequest
  | Notification
  | Exclude<ReplyFrame, { type: "disconnected" }>
  | { type: "ready"; phone: PhoneChange }
  | { type: "call"; id: number; method: string; payload: unknown };

export async function start(
  init: Init,
  plugin: Electron.MessagePortMain,
  parent: { postMessage(message: object): void },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  let document: DocumentChannel | undefined;
  let sequence = 0;
  const events = new Map<string, Notification>();
  function publish(event: Notification) {
    const last = events.get(event.topic);
    if (last && last.payload.revision >= event.payload.revision) return;
    events.set(event.topic, event);
    document?.notify(event);
  }
  const app = createApplication({
    dataDir: init.dataDir,
    settingsChanged: (payload) =>
      publish({ type: "event", topic: "settings.changed", payload }),
    localeChanged: (lang) => parent.postMessage({ type: "locale", lang }),
  });
  const send = (message: object, body?: Uint8Array) =>
    worker.send(message, body);
  const loadingWorkers = createWorkers({
    entryPath: join(init.root, "harness/cli.mjs"),
    port: plugin,
    send,
  });
  const worker = new PythonWorker(
    {
      command: init.command,
      args: init.args,
      dataDir: init.dataDir,
      resourcesDir: init.resourcesDir,
      onFailure: () => {
        if (!signal.aborted) parent.postMessage({ type: "failed" });
      },
    },
    (value, body) => {
      const frame = value as WorkerMessage;
      switch (frame.type) {
        case "ready":
          publish({
            type: "event",
            topic: "phone.changed",
            payload: frame.phone,
          });
          break;
        case "call":
          try {
            const result = app.call(frame.method, frame.payload);
            send({ type: "result", id: frame.id, ok: true, result });
          } catch {
            send({ type: "result", id: frame.id, ok: false });
          }
          break;
        case "event":
          if (frame.topic === "phone.changed") publish(frame);
          if (frame.topic === "minecraft.decision" && frame.payload) {
            // Never replay old game hints into another renderer. Its first
            // authorized status read covers notifications missed while absent.
            const { generation, revision } = frame.payload;
            if (
              Number.isSafeInteger(generation) &&
              generation >= 0 &&
              Number.isSafeInteger(revision) &&
              revision > 0
            ) {
              document?.notify({
                type: "event",
                topic: "minecraft.decision",
                payload: { generation, revision },
              });
            }
          }
          break;
        case "worker":
          // The Python import graph and Pi bundle can load concurrently.
          void loadingWorkers
            .then((host) => host.receive(frame))
            .catch(() => {
              if (!signal.aborted) parent.postMessage({ type: "failed" });
            });
          break;
        default:
          document?.reply(frame, body);
      }
    },
  );
  const abort = () => {
    void worker.stop();
  };
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", abort, { once: true });
    await Promise.all([worker.start(), loadingWorkers]);
    signal.throwIfAborted();
  } catch (error) {
    await worker.stop();
    await loadingWorkers.then(
      (host) => host.shutdown(),
      () => {},
    );
    app.close();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }
  return {
    get pid() {
      return worker.pid;
    },
    connect(port: Electron.MessagePortMain) {
      document?.close();
      document = new DocumentChannel(port, send, () => ++sequence, app.read);
      for (const event of events.values()) document.notify(event);
    },
    async close() {
      document?.close();
      document = undefined;
      try {
        await worker.stop();
      } finally {
        await loadingWorkers.then(
          (host) => host.shutdown(),
          () => {},
        );
        app.close();
      }
    },
  };
}
