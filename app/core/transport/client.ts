import type {
  Notification,
  ReplyFrame,
  RequestFrame,
} from "../../contracts/runtime";
import { resolveAddress, type Command } from "../../contracts/commands.ts";
import { CHUNK_SIZE } from "./framing.ts";

type ClientPort = Pick<
  Electron.MessagePortMain,
  "on" | "start" | "postMessage" | "close"
>;
type WorkerWrite = (header: object, body?: Uint8Array) => void;
interface LocalResponse {
  status: number;
  headers?: Record<string, string>;
  body: Uint8Array;
}
type ReadOperation = (command: Command) => LocalResponse | undefined;
type Exchange = {
  id: number;
  workerId: number;
  mic: boolean;
  upload: boolean;
  uploadCredit: boolean;
  local?: { response: LocalResponse; offset: number };
};

/** A port belongs to one renderer document. Its public IDs are never worker IDs. */
export class DocumentChannel {
  private readonly requests = new Map<number, Exchange>();
  private readonly replies = new Map<number, Exchange>();
  private closed = false;

  constructor(
    private readonly port: ClientPort,
    private readonly write: WorkerWrite,
    private readonly allocate: () => number,
    private readonly read?: ReadOperation,
  ) {
    port.on("message", ({ data }) => this.receive(data));
    port.on("close", () => this.close());
    port.start();
  }

  notify(event: Notification) {
    if (!this.closed) this.port.postMessage(event);
  }

  reply(
    frame: Exclude<ReplyFrame, { type: "disconnected" }>,
    body: Uint8Array,
  ) {
    const exchange = this.replies.get(frame.id);
    if (this.closed || !exchange) return;
    if (frame.type === "upload") exchange.uploadCredit = true;
    if (
      frame.type === "closed" ||
      frame.type === "failed" ||
      (frame.type === "response" && frame.end)
    )
      this.forget(exchange);
    this.port.postMessage({
      ...frame,
      id: exchange.id,
      ...(body.byteLength ? { body } : {}),
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const exchange of this.requests.values()) this.cancel(exchange);
    this.port.close();
  }

  private forget(exchange: Exchange) {
    this.requests.delete(exchange.id);
    this.replies.delete(exchange.workerId);
  }

  private cancel(exchange: Exchange) {
    this.forget(exchange);
    if (exchange.local) return;
    try {
      this.write({ type: "cancel", id: exchange.workerId });
    } catch {
      /* A retiring worker cannot acknowledge another cancellation. */
    }
  }

  private nextChunk(exchange: Exchange) {
    const stream = exchange.local!;
    const { body, status, headers } = stream.response;
    const offset = stream.offset;
    stream.offset = Math.min(offset + CHUNK_SIZE, body.length);
    const end = stream.offset === body.length;
    const chunk =
      offset === 0 && end ? body : body.slice(offset, stream.offset);
    this.port.postMessage({
      type: "response",
      id: exchange.id,
      end,
      body: chunk,
      ...(offset === 0
        ? {
            status,
            headers: {
              "content-type": "application/json",
              "cache-control": "no-store",
              ...headers,
            },
          }
        : {}),
    });
    if (end) this.forget(exchange);
  }

  private receive(frame: RequestFrame) {
    if (this.closed || !Number.isSafeInteger(frame?.id) || frame.id < 1) return;
    const { id, type } = frame;
    const active = this.requests.get(id);
    try {
      if (type === "mic" || type === "request") {
        if (active || this.requests.size >= 128)
          throw Error("Request capacity");
        const workerId = this.allocate();
        const exchange: Exchange = {
          id,
          workerId,
          uploadCredit: false,
          mic: type === "mic",
          upload: type === "request" && !!frame.upload,
        };
        if (type === "mic") {
          this.write({ type, id: workerId });
        } else {
          const route = resolveAddress(frame);
          if (
            frame.body &&
            (!(frame.body instanceof Uint8Array) ||
              frame.body.byteLength > CHUNK_SIZE)
          )
            throw Error("Invalid request body");
          for (const header of [frame.contentType, frame.ifMatch]) {
            if (
              header !== undefined &&
              (typeof header !== "string" ||
                header.length > 512 ||
                /[^\x20-\x7e]/.test(header))
            )
              throw Error("Invalid request metadata");
          }
          if (
            (frame.upload && frame.body) ||
            (route.method === "GET" && (frame.body || frame.upload))
          )
            throw Error("Unexpected body");
          if (route.method === "GET" && this.read) {
            const result = this.read(frame.command);
            if (result) {
              exchange.local = { response: result, offset: 0 };
              this.requests.set(id, exchange);
              return this.nextChunk(exchange);
            }
          }
          this.write(
            {
              type,
              id: workerId,
              command: frame.command,
              ...route,
              upload: exchange.upload,
              "content-type": frame.contentType,
              "if-match": frame.ifMatch,
            },
            frame.body,
          );
        }
        this.requests.set(id, exchange);
        this.replies.set(workerId, exchange);
        return;
      }
      if (!active) return;
      if (type === "cancel") return this.cancel(active);
      if (active.local) {
        if (type === "pull") return this.nextChunk(active);
        throw Error("Invalid response state");
      }
      if (
        (type === "pull" && !active.mic) ||
        (type === "finalize" && active.mic)
      ) {
        this.write({ type, id: active.workerId });
        return;
      }
      if (
        (type === "pcm" && active.mic) ||
        (type === "body" && active.upload && active.uploadCredit)
      ) {
        if (
          !(frame.body instanceof Uint8Array) ||
          frame.body.length > CHUNK_SIZE
        )
          throw Error("Invalid binary frame");
        const end = type === "body" && frame.end === true;
        active.uploadCredit = false;
        if (end) active.upload = false;
        this.write({ type, id: active.workerId, end }, frame.body);
        return;
      }
      throw Error("Invalid request state");
    } catch {
      if (active) this.cancel(active);
      this.port.postMessage({ type: "failed", id });
    }
  }
}
