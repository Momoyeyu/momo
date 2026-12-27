import {getAvatarId} from "./store";
import {presetFor, voiceChoice} from "./voices";
import type { TtsConfig } from "./types";

export function ttsEndpoint(cfg: TtsConfig): {url: string; key: string} {
  return cfg.engine === "index-tts"
    ? {url: cfg.indexUrl ?? "", key: cfg.indexKey ?? ""}
    : {url: cfg.url, key: cfg.key};
}

/** A service credential must never follow the player to another server. */
export function sameSpeechOrigin(before: string, after: string) {
  const origin = (address: string) => {
    if (!/^https?:\/\//i.test(address.trim()) || /[\\\u0000-\u001f]/.test(address)) return null;
    try {
      const url = new URL(address);
      return url.username || url.password ? null : url.origin;
    } catch {
      return null;
    }
  };
  const previous = origin(before);
  return previous !== null && previous === origin(after);
}

// Replacing a recording in place can leave every saved field unchanged.
let revision = 0;
const referenceListeners = new Set<() => void>();
export function subscribeReferenceChanged(listener: () => void) {
  referenceListeners.add(listener);
  return () => { referenceListeners.delete(listener); };
}
export function referenceReplaced() {
  revision++;
  for (const listener of referenceListeners) listener();
}

/** Capture the effective source, including the portrait at the time of the request. */
export function voiceSource(cfg: TtsConfig) {
  if (voiceChoice(cfg) === "custom") {
    const name = typeof cfg.voice === "string" ? cfg.voice.trim() : "";
    return name ? "custom:" + name : "";
  }
  return presetFor(cfg, getAvatarId())?.id ?? "";
}

export function ttsConfigured(cfg: TtsConfig): boolean {
  return !!ttsEndpoint(cfg).url.trim() && !!voiceSource(cfg);
}

export function voiceKey(cfg: TtsConfig) {
  const source = voiceSource(cfg);
  const prompt = source.startsWith("custom:") && cfg.engine !== "index-tts" ? cfg.prompt : undefined;
  const follow = voiceChoice(cfg) === "follow" ? getAvatarId() : undefined;
  const version = source.startsWith("custom:") ? [cfg.referenceVersion, revision] : undefined;
  return JSON.stringify([cfg.engine ?? "gpt-sovits", ttsEndpoint(cfg), source, prompt, follow, version]);
}
