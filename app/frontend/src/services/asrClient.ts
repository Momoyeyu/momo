import { runtime, desktop, type Runtime } from "./runtime";
// SenseVoice uses the same event protocol over a native port or a browser socket.
import { ServiceError } from "../lib/errors";

export interface AsrEvents {
  /** 检测到说话开始（barge-in 触发点）。 */
  onSpeechStarted?: () => void;
  /** Optional count of samples already examined for onset. Never text or authority. */
  onProgress?: (samples: number) => void;
  /** 一段话的最终文本。 */
  onTranscript?: (text: string) => void;
  /** A prior confirmed segment superseded before dispatch. Never a command. */
  onDraft?: (text: string, revision?: number) => void;
  onDiscarded?: (revision?: number) => void;
  onError?: (err: unknown) => void;
  onClose?: (code: number) => void;
}

export interface AsrEngine {
  connect(): Promise<void>;
  send(pcm: Uint8Array): void;
  close(): void;
}

// ---------------------------------------------------------------- builtin

/** 内置 ASR 的 WS 地址：与页面同源，走 vite 代理（dev）/ Rust 私有通道（桌面）。 */
export function builtinAsrUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/api/asr/stream`;
}

export interface BuiltinEvent {
  type: string;
  text?: string;
  message?: string;
  sequence?: number;
  revision?: number;
  utterance?: number;
  samples?: number;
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
  for (const key of ["sequence", "revision", "utterance", "samples"] as const) {
    const value = msg[key];
    if (value !== undefined && (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1))
      return null;
  }
  return {
    type,
    ...(typeof msg.sequence === "number" ? { sequence: msg.sequence } : {}),
    ...(typeof msg.revision === "number" ? { revision: msg.revision } : {}),
    ...(typeof msg.utterance === "number" ? { utterance: msg.utterance } : {}),
    ...(typeof msg.samples === "number" ? { samples: msg.samples } : {}),
    text: typeof msg.text === "string" ? msg.text : undefined,
    message: typeof msg.message === "string" ? msg.message : undefined,
  };
}

class BuiltinAsr implements AsrEngine {
  private channel?: AudioChannel;
  private attempt?: AbortController;

  constructor(
    private readonly events: AsrEvents,
    private readonly url = builtinAsrUrl(),
  ) {}

  connect(): Promise<void> {
    this.close();
    const attempt = new AbortController();
    this.attempt = attempt;
    const { signal } = attempt;
    if (desktop())
      return runtime(signal).then((rt) => this.connectRuntime(rt, signal));
    return this.connectRuntime({ baseUrl: "" }, signal);
  }

  private connectRuntime(rt: Runtime, signal: AbortSignal): Promise<void> {
    // Stop may run after the shared handshake resolves but before this continuation.
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let ready = false;
      let lastTranscript = 0;
      let progress = 0;
      let onset = 0;
      let open = false;
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      const onMessage = (text: string) => {
        const msg = parseBuiltinEvent(text);
        if (!msg || signal.aborted) return;
        // The microphone is an ordered port. A discard and a draft must
        // name the current onset, especially when no desktop revision exists.
        if (msg.utterance !== undefined && (!open || msg.utterance !== onset)) return;
        switch (msg.type) {
          case "ready":
            ready = true;
            resolve();
            break;
          case "speech_progress":
            if (ready && msg.samples && msg.samples > progress) {
              progress = msg.samples;
              this.events.onProgress?.(progress);
            }
            break;
          case "speech_started":
            if (!ready) break;
            onset++;
            open = true;
            this.events.onSpeechStarted?.();
            break;
          case "speech_discarded":
            if (!ready || (!msg.revision && !msg.utterance)) break;
            open = false;
            this.events.onDiscarded?.(msg.revision);
            break;
          case "speech_draft":
            if (!ready || !msg.text?.trim() || (!msg.revision && !msg.utterance) ||
                !msg.sequence || msg.sequence <= lastTranscript) break;
            lastTranscript = msg.sequence;
            this.events.onDraft?.(msg.text, msg.revision);
            break;
          case "transcript":
            if (!ready || !msg.text?.trim() || (onset && !open)) break;
            if (msg.sequence !== undefined) {
              if (msg.sequence <= lastTranscript) break;
              lastTranscript = msg.sequence;
            }
            open = false;
            this.events.onTranscript?.(msg.text);
            break;
          case "error":
            this.events.onError?.(
              new ServiceError("asr", "unreachable", 0, msg.message),
            );
            if (!ready)
              reject(new ServiceError("asr", "unreachable", 0, msg.message));
            break;
          default:
            break;
        }
      };
      const onClose = (code: number) => {
        if (this.channel === channel) this.channel = undefined;
        if (!ready) {
          reject(new ServiceError("asr", "unreachable", code));
        } else if (!signal.aborted) {
          // ready 后被动断开：交给上层收尾
          this.events.onClose?.(code);
        }
      };
      const channel: AudioChannel = rt.native
        ? rt.native.microphone(onMessage, onClose)
        : browserMicrophone(rt, this.url, onMessage, onClose, () => {
            if (!ready) reject(new ServiceError("asr", "unreachable"));
          });
      this.channel = channel;
    });
  }

  send(pcm: Uint8Array): void {
    this.channel?.send(pcm);
  }

  close(): void {
    const channel = this.channel;
    this.channel = undefined;
    this.attempt?.abort();
    this.attempt = undefined;
    // Stop is a cancellation. Flushing after this point could start a billed
    // spelling request for a transcript the player explicitly discarded.
    channel?.close();
  }
}

interface AudioChannel {
  send(bytes: Uint8Array): void;
  close(): void;
}

function browserMicrophone(
  rt: Runtime,
  url: string,
  message: (text: string) => void,
  close: (code: number) => void,
  error: () => void,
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
  socket.onerror = error;
  return {
    send(bytes) {
      if (socket.readyState === WebSocket.OPEN)
        socket.send(bytes as Uint8Array<ArrayBuffer>);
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
