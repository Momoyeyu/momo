import type { PortraitId } from "./portraits";

/** Renderer notifications contain only a cursor. Credentials travel only in explicit requests. */
export interface SettingsChanged {
  readonly revision: number;
}

/** Language and audio edits commute. Each connection list or model profile is replaced as a unit. */
export interface SettingsPatch {
  general?: Record<string, unknown>;
  llm?: Record<string, unknown>;
  tts?: Record<string, unknown>;
  extensions?: unknown[];
  avatarId?: PortraitId;
}

export interface SettingsSnapshot extends SettingsChanged {
  readonly state: Record<string, unknown> | null;
  readonly conflict?: true;
}
