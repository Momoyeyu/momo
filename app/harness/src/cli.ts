import { createInterface } from "node:readline";
import { existsSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { completeOnce } from "./completion.ts";
import { AgentSession } from "./session.ts";

export { AgentSession };

/** One scoped, cancellable endpoint shared by the desktop and standalone stdio clients. */
export function createPiEndpoint(write: (frame: object) => void) {
  const runs = new Map();
  let nextId = 0;
  let closed = false;

  async function start(frame) {
    const runId = frame.id;
    if (typeof runId !== "string" || !runId || runs.has(runId)) return;
    const abort = new AbortController();
    const pending = new Map();
    runs.set(runId, { abort, pending });
    abort.signal.addEventListener(
      "abort",
      () => {
        for (const value of pending.values()) value.reject(new Error("Run aborted"));
        pending.clear();
      },
      { once: true },
    );
    function request(method, params, onChunk?) {
      if (abort.signal.aborted) return Promise.reject(new Error("Run aborted"));
      const id = String(++nextId);
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, onChunk });
        write({ type: "request", runId, id, method, params });
      });
    }
    try {
      if (frame.type === "complete") {
        const result = await completeOnce(frame.params, abort.signal);
        write({ type: "done", runId, result });
        return;
      }
      const session = new AgentSession(
        frame.params,
        request,
        (event) => write({ type: "event", runId, event }),
        abort.signal,
      );
      write({ type: "done", runId, stopReason: await session.run() });
    } catch (error) {
      write({ type: "fatal", runId, error: String(error?.message ?? "Pi request failed").slice(0, 512) });
    } finally {
      abort.abort();
      runs.delete(runId);
    }
  }

  function receive(frame) {
    if (closed) return;
    if (frame.type === "start" || frame.type === "complete") {
      void start(frame);
      return;
    }
    const run = runs.get(frame.runId);
    if (!run) return;
    if (frame.type === "abort") {
      run.abort.abort();
      return;
    }
    const entry = run.pending.get(frame.id);
    if (!entry) return;
    if (frame.type === "chunk") {
      try {
        entry.onChunk?.(frame.chunk);
      } catch (error) {
        entry.reject(error);
        run.pending.delete(frame.id);
      }
    } else if (frame.type === "result" || frame.type === "error") {
      run.pending.delete(frame.id);
      if (frame.type === "result") entry.resolve(frame.result);
      else entry.reject(new Error(String(frame.error ?? "Host failure").slice(0, 512)));
    }
  }

  function close() {
    closed = true;
    for (const run of runs.values()) run.abort.abort();
  }

  return { receive, close };
}

function listen() {
  const endpoint = createPiEndpoint((frame) => process.stdout.write(JSON.stringify(frame) + "\n"));
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (Buffer.byteLength(line) > 48 * 1024 * 1024) {
      input.close();
      return;
    }
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      input.close();
      return;
    }
    if (!frame || typeof frame !== "object") {
      input.close();
      return;
    }
    endpoint.receive(frame);
  });
  input.on("close", endpoint.close);
}

const entry = process.argv[1];
// Node 23 does not expose import.meta.main. Its default loader resolves
// symlinks; --preserve-symlinks-main retains the path supplied by the caller.
const main = import.meta.main ?? (entry && existsSync(entry) &&
  (pathToFileURL(entry).href === import.meta.url || pathToFileURL(realpathSync(entry)).href === import.meta.url));
if (main) listen();
