import { address } from "../../../contracts/commands.ts";
import type {
  ReplyFrame,
  RequestFrame,
  RuntimeBridge,
} from "../../../contracts/runtime";

type Listener = (frame: Exclude<ReplyFrame, { type: "disconnected" }>) => void;
type Exchange = { receive: Listener; fail: (error: unknown) => void };
const chunkLimit = 256 * 1024;
const encoder = new TextEncoder();

/** Web streams at the renderer boundary let every feature share its web and native parsers. */
export class NativeTransport {
  private next = 0;
  private readonly active = new Map<number, Exchange>();
  private readonly post: (frame: RequestFrame) => void;

  constructor(
    bridge: Pick<RuntimeBridge, "postRuntime" | "onRuntimeReply">,
    disconnected: () => void,
  ) {
    this.post = (frame) => bridge.postRuntime(frame);
    const detach = bridge.onRuntimeReply((frame) => {
      if (frame.type === "disconnected") {
        detach();
        disconnected();
        for (const exchange of this.active.values())
          exchange.fail(Error("Application disconnected"));
        return;
      }
      const entry = this.active.get(frame.id);
      if (!entry) return;
      try {
        if (frame.type === "failed")
          entry.fail(Error("Application operation failed"));
        else entry.receive(frame);
      } catch (error) {
        entry.fail(error);
      }
    });
  }

  async request(url: string, init: RequestInit = {}) {
    const { signal, body } = init;
    signal?.throwIfAborted();
    const target = address((init.method ?? "GET").toUpperCase(), url);
    const headers = new Headers(init.headers);
    const id = ++this.next;
    // Avoid allocating a Blob or stream for small JSON commands. Larger inputs are
    // pulled one chunk at a time, including browser-generated multipart boundaries.
    let bytes: Uint8Array | undefined;
    let upload: ReadableStreamDefaultReader<Uint8Array> | undefined;
    if (typeof body === "string" && body.length <= chunkLimit)
      bytes = encoder.encode(body);
    if (body != null && (!bytes || bytes.byteLength > chunkLimit)) {
      bytes = undefined;
      const encoded = new Response(body);
      upload = encoded.body?.getReader();
      if (!headers.has("content-type") && encoded.headers.has("content-type"))
        headers.set("content-type", encoded.headers.get("content-type")!);
    }
    let remainder = new Uint8Array(0) as Uint8Array;
    let output: ReadableStreamDefaultController<Uint8Array> | undefined;
    const finish = () => {
      if (!this.active.delete(id)) return false;
      signal?.removeEventListener("abort", abort);
      void upload?.cancel().catch(() => {});
      return true;
    };
    const cancel = () => {
      if (finish()) this.post({ type: "cancel", id });
    };
    const abort = () => {
      this.active
        .get(id)
        ?.fail(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const sendChunk = async () => {
      if (!upload) throw Error("Unexpected upload request");
      let done = false;
      while (!remainder.length && !done) {
        const next = await upload.read();
        done = next.done;
        if (!done && next.value) remainder = next.value;
      }
      if (!this.active.has(id)) return;
      const part = remainder.slice(0, chunkLimit);
      remainder = remainder.subarray(part.length);
      this.post({ type: "body", id, body: part, end: done });
    };
    return new Promise<Response>((resolve, reject) => {
      const fail = (error: unknown) => {
        if (!this.active.has(id)) return;
        output?.error(error);
        reject(error);
        try {
          cancel();
        } catch {
          /* The port may already be closed. */
        }
      };
      const receive: Listener = (frame) => {
        if (frame.type === "upload") {
          void sendChunk().catch(fail);
          return;
        }
        if (frame.type !== "response")
          throw Error("Unexpected application response");
        if (frame.status !== undefined) {
          const meta = { status: frame.status, headers: frame.headers };
          if (frame.end) {
            const response = new Response(
              frame.body?.length
                ? (frame.body as Uint8Array<ArrayBuffer>)
                : null,
              meta,
            );
            finish();
            resolve(response);
            return;
          }
          const stream = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                output = controller;
              },
              pull: () => {
                if (this.active.has(id)) this.post({ type: "pull", id });
              },
              cancel,
            },
            { highWaterMark: 0 },
          );
          resolve(new Response(stream, meta));
        }
        if (!output) throw Error("Missing application response headers");
        if (frame.body?.length) output.enqueue(frame.body);
        else if (!frame.end) this.post({ type: "pull", id });
        if (frame.end) {
          finish();
          output.close();
        }
      };
      this.active.set(id, { receive, fail });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        this.post({
          type: "request",
          id,
          ...target,
          body: bytes,
          upload: upload ? true : undefined,
          contentType: headers.get("content-type") ?? undefined,
          ifMatch: headers.get("if-match") ?? undefined,
        });
      } catch (error) {
        fail(error);
      }
    });
  }

  microphone(message: (text: string) => void, close: (code: number) => void) {
    const id = ++this.next;
    const stop = (code: number) => {
      if (this.active.delete(id)) close(code);
    };
    this.active.set(id, {
      fail: () => stop(1011),
      receive: (frame) => {
        if (frame.type === "speech") message(frame.text);
        else if (frame.type === "closed") stop(frame.code);
      },
    });
    try {
      this.post({ type: "mic", id });
    } catch (error) {
      this.active.delete(id);
      throw error;
    }
    return {
      send: (body: Uint8Array) => {
        if (this.active.has(id)) this.post({ type: "pcm", id, body });
      },
      finalize: () => {
        if (this.active.has(id)) this.post({ type: "finalize", id });
      },
      close: () => {
        if (!this.active.has(id)) return;
        stop(1000);
        this.post({ type: "cancel", id });
      },
    };
  }
}
