/**
 * Explicit /v1/realtime transport. Pi still owns the message journal, tool
 * catalog, projection, execution and cancellation. One socket may serve several
 * steps of ONE turn, with no default server-side conversation.
 */
import { randomUUID } from "node:crypto";
import WebSocket from "ws";

const MAX_EVENT = 16 * 1024 * 1024;
const MAX_BYTES = 48 * 1024 * 1024;
const TIMEOUT = 60_000;
const encoder = new TextEncoder();

export function isRealtime(url: URL) {
  return url.pathname.replace(/\/+$/, "").endsWith("/v1/realtime");
}

function check(value: unknown): asserts value {
  if (!value) throw new Error("MOMO_BAD_COMPLETION");
}

function address(config) {
  const url = new URL(config.url);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  check(isRealtime(url) && (url.protocol === "https:" || (url.protocol === "http:" && loopback)));
  check(!url.username && !url.password && !url.hash && !url.search);
  check(!config.thinking && typeof config.model === "string" && config.model.trim().length > 0);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.searchParams.set("model", config.model);
  return url.toString();
}

const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const PNG_END = Buffer.from("0000000049454e44ae426082", "hex");

function projectedImage(url: string) {
  // Projection normalizes images upstream. Reject mismatched formats at the
  // last boundary too. This transport only admits canonical PNG or JPEG data.
  check(typeof url === "string" && url.length <= MAX_EVENT);
  const comma = url.indexOf(",");
  const kind = url.slice(0, comma);
  check(kind === "data:image/png;base64" || kind === "data:image/jpeg;base64");
  const payload = url.slice(comma + 1);
  const bytes = Buffer.from(payload, "base64");
  check(bytes.toString("base64") === payload);
  if (kind === "data:image/png;base64") {
    check(
      bytes.length >= 57 &&
        bytes.subarray(0, PNG_HEADER.length).equals(PNG_HEADER) &&
        bytes.subarray(-PNG_END.length).equals(PNG_END),
    );
  } else {
    check(
      bytes.length > 12 &&
        bytes.readUIntBE(0, 3) === 0xffd8ff &&
        bytes.readUInt16BE(bytes.length - 2) === 0xffd9,
    );
  }
  return url;
}

function parts(role: string, content) {
  const segments = typeof content === "string" ? [{ type: "text", text: content }] : content;
  check(Array.isArray(segments));
  return segments.map((part) => {
    if (part?.type === "text") {
      check(typeof part.text === "string");
      return { type: role === "assistant" ? "output_text" : "input_text", text: part.text };
    }
    // Only accept pixels materialized by the local projection. In particular,
    // microphone samples, audio URLs and remote images cannot enter this channel.
    check(role === "user" && part?.type === "image_url");
    return { type: "input_image", image_url: projectedImage(part.image_url?.url) };
  });
}

function inputItems(messages) {
  const result = [];
  for (const row of messages) {
    const { role, content } = row;
    if (role === "tool") {
      check(typeof row.tool_call_id === "string" && typeof content === "string");
      result.push({ type: "function_call_output", call_id: row.tool_call_id, output: content });
      continue;
    }
    check(["system", "user", "assistant"].includes(role));
    if (content) result.push({ type: "message", role, content: parts(role, content) });
    if (role !== "assistant") continue;
    for (const call of row.tool_calls ?? []) {
      check(
        call.type === "function" &&
          typeof call.id === "string" &&
          typeof call.function.name === "string" &&
          typeof call.function.arguments === "string",
      );
      result.push({
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      });
    }
  }
  return result;
}

function prepare(payload, tag) {
  const tools = (payload.tools ?? []).map((tool) => {
    check(tool?.type === "function" && typeof tool.function?.name === "string");
    const { name, description, parameters } = tool.function;
    return { type: "function", name, description, parameters };
  });
  const choice = payload.tool_choice ?? "auto";
  check(["auto", "none", "required"].includes(choice));
  const request = {
    type: "response.create",
    response: {
      conversation: "none",
      output_modalities: ["text"],
      metadata: { request: tag },
      instructions: "",
      input: inputItems(payload.messages),
      tools,
      // Non-reasoning Realtime models reject parallel_tool_calls. Pi applies
      // its own scheduling and authorization to the final, complete call list.
      tool_choice: tools.length ? choice : "none",
      max_output_tokens: Math.min(4096, payload.max_tokens ?? 4096),
    },
  };
  const json = JSON.stringify(request);
  check(Buffer.byteLength(json) <= MAX_EVENT);
  return { json, names: new Set(tools.map((tool) => tool.name)) };
}

function finish(response, names) {
  check(response.status === "completed" && Array.isArray(response.output));
  const calls = [],
    seen = new Set();
  let text = "";
  for (const item of response.output) {
    check(item.status === undefined || item.status === "completed");
    if (item.type === "message") {
      check(item.role === "assistant" && Array.isArray(item.content));
      for (const part of item.content) {
        check(part.type === "output_text" && typeof part.text === "string");
        text += part.text;
      }
    } else if (item.type === "function_call") {
      const { name, call_id: id, arguments: args } = item;
      check(typeof id === "string" && id.length && !seen.has(id) && names.has(name));
      check(typeof args === "string");
      const value = JSON.parse(args);
      check(value && typeof value === "object" && !Array.isArray(value));
      seen.add(id);
      calls.push({ type: "function", id, function: { name, arguments: args } });
    } else check(item.type === "reasoning");
  }
  const usage = response.usage;
  return {
    message: { role: "assistant", content: text, ...(calls.length && { tool_calls: calls }) },
    reason: calls.length ? "tool_calls" : "stop",
    usage: usage
      ? {
          prompt_tokens: usage.input_tokens,
          completion_tokens: usage.output_tokens,
          total_tokens: usage.total_tokens,
          prompt_cache_hit_tokens: usage.input_token_details?.cached_tokens ?? 0,
          prompt_tokens_details: { cached_tokens: usage.input_token_details?.cached_tokens ?? 0 },
        }
      : {},
  };
}

export class RealtimeTurn {
  private socket?: WebSocket;
  private ready = false;
  private ended = false;
  private destination?: string;
  private key?: string;
  private inflight?: { receive: (event: any) => void; fail: (reason: string) => void; id?: string };

  private connection(url: string, key: string) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) throw new Error("llm unreachable");
    check(this.destination === url && this.key === key);
    return this.socket;
  }

  private connect(url: string, key: string) {
    check(!this.ended && !this.socket);
    this.destination = url;
    this.key = key;
    const socket = (this.socket = new WebSocket(url, {
      headers: key ? { Authorization: "Bearer " + key } : {},
      followRedirects: false,
      perMessageDeflate: false,
      maxPayload: MAX_EVENT,
      handshakeTimeout: 10_000,
    }));
    socket.on("message", (raw, binary) => {
      if (this.socket !== socket) return;
      try {
        check(!binary);
        const event = JSON.parse(raw.toString());
        check(typeof event.type === "string");
        if (event.type === "error") throw Error();
        if (event.type === "session.created") {
          check(!this.ready);
          this.ready = true;
        }
        this.inflight?.receive(event);
      } catch {
        this.close("MOMO_BAD_COMPLETION");
      }
    });
    const lost = () => {
      if (this.socket === socket) this.close("llm unreachable");
    };
    socket.on("error", lost);
    socket.on("close", lost);
  }

  /** The host's prepare callback checks grants and consumes single-use pixels.
   * Never hold that projection across a handshake, even on a screen reaction
   * where the very first step may already include an image. */
  async beforeProjection(config, signal: AbortSignal) {
    if (!config.url || !isRealtime(new URL(config.url))) return;
    signal.throwIfAborted();
    if (this.ended) throw new Error("llm unreachable");
    const url = address(config);
    const key = config.key ?? "";
    check(!this.inflight);
    if (this.ready) {
      this.connection(url, key);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const cancel = () => this.close("cancelled");
      const timeout = setTimeout(() => this.close("llm timeout"), TIMEOUT);
      timeout.unref();
      const clear = () => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        this.inflight = undefined;
      };
      this.inflight = {
        receive: (event) => {
          check(event.type === "session.created");
          clear();
          resolve();
        },
        fail: (reason) => {
          clear();
          reject(new Error(reason));
        },
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        this.connect(url, key);
      } catch {
        this.close("llm unreachable");
      }
    });
    if (signal.aborted) this.close();
    signal.throwIfAborted();
  }

  close(reason = "cancelled") {
    // An idle disconnect also retires this turn. A new session requires a
    // fresh host projection, never a retry with the old tool receipts.
    this.ended = true;
    const socket = this.socket,
      active = this.inflight;
    this.socket = this.inflight = this.destination = this.key = undefined;
    this.ready = false;
    active?.fail(reason);
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    if (socket.readyState !== WebSocket.OPEN) {
      socket.terminate();
      return;
    }
    if (active?.id) socket.send(JSON.stringify({ type: "response.cancel", response_id: active.id }));
    socket.close();
    const force = setTimeout(() => socket.terminate(), 500);
    force.unref();
    socket.once("close", () => clearTimeout(force));
  }

  /** Feed the existing pinned pi-ai decoder. It sees the same bounded delta
   * and final usage contract as the HTTP provider, never a partial tool call. */
  fetch(config, signal: AbortSignal, completion?, once = false) {
    return async (_url, init) => {
      const url = address(config);
      const tag = randomUUID();
      const payload = completion?.completePayload ?? JSON.parse(init.body);
      const { json, names } = prepare(payload, tag);
      const abort = AbortSignal.any([signal, init.signal].filter(Boolean));
      abort.throwIfAborted();
      // One-shot diagnostics validate their complete payload before dialing.
      // An agent may only use the socket established before host projection.
      if (once) {
        await this.beforeProjection(config, abort);
        if (abort.aborted) this.close();
      }
      abort.throwIfAborted();
      const socket = this.connection(url, config.key ?? "");
      check(!this.inflight);
      const body = new ReadableStream({
        start: (controller) => {
          let timer,
            text = "",
            bytes = 0;
          const cancel = () => this.close("cancelled");
          const clear = () => {
            clearTimeout(timer);
            abort.removeEventListener("abort", cancel);
          };
          const reset = () => {
            clearTimeout(timer);
            timer = setTimeout(() => this.close("llm timeout"), TIMEOUT);
            timer.unref();
          };
          const emit = (delta, finish_reason = null, usage = undefined) => {
            const chunk = { choices: [{ index: 0, delta, finish_reason }], usage };
            controller.enqueue(encoder.encode("data: " + JSON.stringify(chunk) + "\n\n"));
          };
          const pending = (this.inflight = {
            id: undefined as string | undefined,
            fail: (reason) => {
              clear();
              controller.error(new Error(reason));
            },
            receive: (event) => {
              bytes += Buffer.byteLength(JSON.stringify(event));
              check(bytes <= MAX_BYTES);
              if (event.type === "response.created") {
                check(!pending.id && event.response?.metadata?.request === tag);
                check(typeof event.response?.id === "string" && event.response.id.length);
                pending.id = event.response.id;
                reset();
              } else if (event.type === "response.output_text.delta") {
                check(pending.id && event.response_id === pending.id && typeof event.delta === "string");
                text += event.delta;
                if (!completion) emit({ content: event.delta });
                reset();
              } else if (event.type === "response.done") {
                const response = event.response;
                check(pending.id && response?.id === pending.id && response.metadata?.request === tag);
                const { message, reason, usage } = finish(response, names);
                check(message.content.startsWith(text));
                const tail = completion ? message.content : message.content.slice(text.length);
                const calls = message.tool_calls?.map((call, index) => ({ ...call, index }));
                completion?.receiveJson({ choices: [{ message, finish_reason: reason }], usage });
                emit({ ...(tail && { content: tail }), ...(calls && { tool_calls: calls }) }, reason, usage);
                controller.enqueue(encoder.encode("data: [DONE]\n\n"));
                controller.close();
                clear();
                this.inflight = undefined;
                if (once) this.close();
              }
            },
          });
          abort.addEventListener("abort", cancel, { once: true });
          reset();
          try {
            socket.send(json);
          } catch {
            this.close("llm unreachable");
          }
        },
        cancel: () => this.close(),
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    };
  }
}
