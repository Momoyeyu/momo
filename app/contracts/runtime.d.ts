import type { Address } from "./commands";
import type { PhoneChange } from "./phone";
import type { SettingsChanged } from "./settings";

export interface RuntimeInfo {
  transport: "tauri-channel";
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

/** An invalidation only. The owner must read status and claim the decision. */
export type MinecraftDecisionWake = { generation: number; revision: number };
/** Revocation only. Scoped to one authorized desktop visit in this renderer. */
export type DesktopHandoff = { leaseId: string; revision: number };

export type Notification =
  | { type: "event"; topic: "phone.changed"; payload: PhoneChange }
  | { type: "event"; topic: "desktop.handoff"; payload: DesktopHandoff }
  | {
      type: "event";
      topic: "minecraft.decision";
      payload: MinecraftDecisionWake;
    }
  | { type: "event"; topic: "settings.changed"; payload: SettingsChanged };

export interface RuntimeBridge {
  onDesktopHandoff?(listener: (event: DesktopHandoff) => void): () => void;
  postRuntime(frame: RequestFrame): void;
  onRuntimeReply(listener: (frame: ReplyFrame) => void): () => void;
  onPhoneChanged(listener: (event: PhoneChange) => void): () => void;
  onMinecraftDecision?(
    listener: (event: MinecraftDecisionWake) => void,
  ): () => void;
  onSettingsChanged(listener: (event: SettingsChanged) => void): () => void;
}
