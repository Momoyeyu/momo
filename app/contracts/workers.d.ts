/** Private core ↔ domain worker frames. Never forwarded to a renderer. */
interface WorkerChannel {
  type: "worker";
  worker: "pi" | "plugin";
  channel: string;
}

export type WorkerRequest = WorkerChannel &
  (
    | { op: "open"; purpose?: "probe" }
    | { op: "close" }
    | { op: "send"; packet: object }
  );

export type WorkerReply = WorkerChannel &
  ({ op: "closed" } | { op: "packet"; packet: object });
