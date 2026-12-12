import { runtime, desktop, type Runtime } from "./runtime";
// SenseVoice uses the same event protocol over a native port or a browser socket.
import { ServiceError } from "../lib/errors";

export interface AsrEvents {
  /** 检测到说话开始（barge-in 触发点）。 */
  onSpeechStarted?: () => void;
  /** 一段话的最终文本。 */
  onTranscript?: (text: string) => void;
  onError?: (err: unknown) => void;
  onClose?: (code: number) => void;
}

export interface AsrEngine {
  connect(): Promise<void>;
  send(pcm: Uint8Array): void;
  close(): void;
}

// ---------------------------------------------------------------- builtin

/** 内置 ASR 的 WS 地址：与页面同源，走 vite 代理（dev）/ 受控 backend 连接（Electron）。 */
export function builtinAsrUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/asr/stream`;
}

export interface BuiltinEvent {
  type: string;
  text?: string;
  message?: string;
}

/** 解析内置端点下行的 JSON；非法/未知给 null（上游协议演进时静默忽略）。 */
export function parseBuiltinEvent(raw: string): BuiltinEvent | null {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;
  const msg = obj as Record<string, unknown>;
  const type = typeof msg.type === "string" ? msg.type : "";
  if (!type) return null;
  return {
    type,
    text: typeof msg.text === "string" ? msg.text : undefined,
    message: typeof msg.message === "string" ? msg.message : undefined,
  };
}

class BuiltinAsr implements AsrEngine {
  private channel?: AudioChannel;
  private closing = false;

  constructor(
    private readonly events: AsrEvents,
    private readonly url = builtinAsrUrl(),
  ) {}

  connect(): Promise<void> {
    if (desktop()) return runtime().then((rt) => this.connectRuntime(rt));
    return this.connectRuntime({ baseUrl: "" });
  }

  private connectRuntime(rt: Runtime): Promise<void> {
    this.closing = false;
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onMessage = (text: string) => {
        const msg = parseBuiltinEvent(text);
        if (!msg) return;
        if (this.closing && msg.type !== "finalized") return;
        switch (msg.type) {
          case "ready":
            if (!settled) {
              settled = true;
              resolve();
            }
            break;
          case "speech_started":
            this.events.onSpeechStarted?.();
            break;
          case "transcript":
            if (msg.text) this.events.onTranscript?.(msg.text);
            break;
          case "finalized":
            // finalize 的应答：可以安全关闭
            try {
              channel.close();
            } catch {
              // 已关闭
            }
            break;
          case "error":
            this.events.onError?.(
              new ServiceError("asr", "unreachable", 0, msg.message),
            );
            if (!settled) {
              settled = true;
              reject(new ServiceError("asr", "unreachable", 0, msg.message));
            }
            break;
          default:
            break;
        }
      };
      const onClose = (code: number) => {
        if (this.channel === channel) this.channel = undefined;
        if (!settled) {
          settled = true;
          reject(new ServiceError("asr", "unreachable", code));
        } else if (!this.closing) {
          // ready 后被动断开：交给上层收尾
          this.events.onClose?.(code);
        }
      };
      const channel: AudioChannel = rt.native
        ? rt.native.microphone(onMessage, onClose)
        : browserMicrophone(rt, this.url, onMessage, onClose);
      this.channel = channel;
    });
  }

  send(pcm: Uint8Array): void {
    if (!this.closing) this.channel?.send(pcm);
  }

  close(): void {
    const channel = this.channel;
    if (!channel || this.closing) return;
    this.closing = true;
    // Allow the recognizer to flush VAD before releasing the channel.
    try {
      channel.finalize();
    } finally {
      setTimeout(() => channel.close(), 400);
    }
  }
}

interface AudioChannel {
  send(bytes: Uint8Array): void;
  finalize(): void;
  close(): void;
}

function browserMicrophone(
  rt: Runtime,
  url: string,
  message: (text: string) => void,
  close: (code: number) => void,
): AudioChannel {
  const socket = new WebSocket(
    rt.baseUrl ? rt.baseUrl.replace(/^http/, "ws") + "/api/asr/stream" : url,
  );
  if (rt.token)
    socket.onopen = () =>
      socket.send(JSON.stringify({ type: "authenticate", token: rt.token }));
  socket.binaryType = "arraybuffer";
  socket.onmessage = (event) => {
    if (typeof event.data === "string") message(event.data);
  };
  socket.onclose = (event) => close(event.code);
  return {
    send(bytes) {
      if (socket.readyState === WebSocket.OPEN)
        socket.send(bytes as Uint8Array<ArrayBuffer>);
    },
    finalize() {
      if (socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: "finalize" }));
      else socket.close(1000);
    },
    close() {
      socket.close(1000);
    },
  };
}

/** Only the application's built-in recognizer is used. */
export function createAsr(events: AsrEvents): AsrEngine {
  return new BuiltinAsr(events);
}
