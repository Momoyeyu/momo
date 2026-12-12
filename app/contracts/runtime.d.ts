import type { Address } from "./commands";
import type { PhoneChange } from "./phone";
import type { SettingsChanged } from "./settings";

export interface RuntimeInfo {
  transport: "message-port";
  instanceId: string;
}

export type RequestFrame =
  | ({
      type: "request";
      id: number;
      body?: Uint8Array;
      upload?: true;
      contentType?: string;
      ifMatch?: string;
    } & Address)
  | { type: "body"; id: number; body: Uint8Array; end: boolean }
  | { type: "pcm"; id: number; body: Uint8Array }
  | { type: "mic"; id: number }
  | { type: "pull" | "cancel" | "finalize"; id: number };

export type ReplyFrame =
  | {
      type: "response";
      id: number;
      status?: number;
      headers?: Record<string, string>;
      body?: Uint8Array;
      end: boolean;
    }
  | { type: "speech"; id: number; text: string }
  | { type: "closed"; id: number; code: number }
  | { type: "upload" | "failed"; id: number }
  | { type: "disconnected" };

export type Notification =
  | { type: "event"; topic: "phone.changed"; payload: PhoneChange }
  | { type: "event"; topic: "settings.changed"; payload: SettingsChanged };

export interface RuntimeBridge {
  postRuntime(frame: RequestFrame): void;
  onRuntimeReply(listener: (frame: ReplyFrame) => void): () => void;
  onPhoneChanged(listener: (event: PhoneChange) => void): () => void;
  onSettingsChanged(listener: (event: SettingsChanged) => void): () => void;
}
