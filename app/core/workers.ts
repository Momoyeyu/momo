/** The application core owns Pi directly. Only plugin traffic crosses the privileged MessagePort. */
import { pathToFileURL } from "node:url";
import type { WorkerReply, WorkerRequest } from "../contracts/workers";

export type { WorkerRequest };

interface PluginPort {
  on(
    event: "message",
    handler: (message: { data: WorkerReply }) => void,
  ): unknown;
  once(event: "close", handler: () => void): unknown;
  postMessage(message: WorkerRequest): void;
  start(): void;
  close(): void;
}

interface PiEndpoint {
  receive(packet: object): void;
  close(): void;
}

interface WorkerOptions {
  port: PluginPort;
  send(frame: WorkerReply): void;
}

type PiFactory = (send: (packet: object) => void) => PiEndpoint;
type PluginScope = "session" | "probe";

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** A connectivity test gets its own authenticated host, but never a tool
 * execution permit, a native QQ runtime or a channel to the player's inbox. */
function allowsProbe(packet: Record<string, unknown>) {
  const { method, params } = packet;
  if (!record(params)) return false;
  switch (method) {
    case "hello":
      return params.qqRuntime === undefined;
    case "plugins.configure": {
      const list = params.plugins;
      return (
        Array.isArray(list) &&
        list.length === 1 &&
        list[0]?.type === "mcp" &&
        list[0].id === "probe"
      );
    }
    case "heartbeat":
    case "plugins.listTools":
    case "shutdown":
      return true;
    default:
      return false;
  }
}

export async function createWorkers({
  entryPath,
  ...options
}: WorkerOptions & { entryPath: string }) {
  // Only the packaged entry selected by the main process can execute here.
  const { createPiEndpoint } = await import(pathToFileURL(entryPath).href);
  if (typeof createPiEndpoint !== "function") throw Error("Invalid Pi runtime");
  return bindWorkers(options, createPiEndpoint);
}

export function bindWorkers(
  { port, send }: WorkerOptions,
  createPiEndpoint: PiFactory,
) {
  const pi = new Map<string, PiEndpoint>();
  const plugins = new Map<string, PluginScope>();
  let pluginClosed = false;
  let stopping = false;

  function shutdown() {
    if (!stopping) {
      stopping = true;
      for (const endpoint of pi.values()) endpoint.close();
      pi.clear();
      plugins.clear();
      port.close();
    }
    return Promise.resolve();
  }

  function closed(worker: WorkerRequest["worker"], channel: string) {
    try {
      send({ type: "worker", worker, channel, op: "closed" });
    } catch {
      // The domain worker exited. No pending channel can be serviced.
      void shutdown();
    }
  }

  function pluginLost() {
    pluginClosed = true;
    for (const channel of plugins.keys()) closed("plugin", channel);
    plugins.clear();
  }

  function post(message: WorkerRequest) {
    try {
      port.postMessage(message);
    } catch {
      pluginLost();
      port.close();
    }
  }

  function retire(worker: WorkerRequest["worker"], channel: string) {
    if (worker === "plugin") {
      if (plugins.delete(channel))
        post({ type: "worker", worker, channel, op: "close" });
    } else {
      const endpoint = pi.get(channel);
      pi.delete(channel);
      endpoint?.close();
    }
  }

  function deliver(
    worker: WorkerRequest["worker"],
    channel: string,
    packet: object,
  ) {
    try {
      send({ type: "worker", worker, channel, op: "packet", packet });
    } catch {
      // Oversized or unserializable output must fail this session, not the
      // process or an unrelated run. A closed pipe also triggers shutdown.
      retire(worker, channel);
      closed(worker, channel);
    }
  }

  // A plugin cannot impersonate Pi or invoke an RPC by sending a new envelope.
  port.on("message", ({ data }) => {
    if (
      stopping ||
      data?.type !== "worker" ||
      data.worker !== "plugin" ||
      data.op !== "packet"
    )
      return;
    const { channel, packet } = data;
    const scope = plugins.get(channel);
    if (!scope) return;
    if (
      !record(packet) ||
      packet.v !== 1 ||
      (typeof packet.event !== "string" &&
        (typeof packet.id !== "string" || typeof packet.ok !== "boolean"))
    ) {
      retire("plugin", channel);
      closed("plugin", channel);
      return;
    }
    if (scope === "probe" && "event" in packet) return;
    deliver("plugin", channel, packet);
  });
  port.once("close", pluginLost);
  port.start();

  function receive(frame: WorkerRequest) {
    if (stopping || frame?.type !== "worker") return;
    const { channel, worker, op } = frame;
    if (worker !== "plugin" && worker !== "pi") return;
    if (typeof channel !== "string" || !/^[a-f0-9]{32}$/.test(channel)) return;
    if (op === "open") {
      if (pi.has(channel) || plugins.has(channel)) return;
      if (
        frame.purpose !== undefined &&
        (worker !== "plugin" || frame.purpose !== "probe")
      )
        return closed(worker, channel);
      if (worker === "plugin") {
        if (pluginClosed) return closed(worker, channel);
        plugins.set(channel, frame.purpose ?? "session");
        post(frame);
      } else if (worker === "pi") {
        const endpoint = createPiEndpoint((packet) => {
          if (!stopping && pi.get(channel) === endpoint)
            deliver(worker, channel, packet);
        });
        pi.set(channel, endpoint);
      }
    } else if (op === "close") {
      retire(worker, channel);
    } else if (op === "send" && record(frame.packet)) {
      if (worker === "plugin") {
        const scope = plugins.get(channel);
        if (!scope) return;
        if (scope === "probe" && !allowsProbe(frame.packet)) {
          deliver(worker, channel, {
            v: 1,
            id: frame.packet.id,
            ok: false,
            error: { code: "FORBIDDEN" },
          });
          return;
        }
        post(frame);
      } else if (worker === "pi") {
        pi.get(channel)?.receive(frame.packet);
      }
    }
  }

  return { receive, shutdown };
}
