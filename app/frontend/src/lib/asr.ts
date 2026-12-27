import {getAvatarId} from "./store";
import {presetFor, voiceChoice} from "./voices";
import type { TtsConfig } from "./types";

export function ttsEndpoint(cfg: TtsConfig): {url: string; key: string} {
  return cfg.engine === "index-tts"
    ? {url: cfg.indexUrl ?? "", key: cfg.indexKey ?? ""}
    : {url: cfg.url, key: cfg.key};
}

// Replacing a recording in place can leave every saved field unchanged.
let revision = 0;
export function referenceReplaced() { revision++; }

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
  return JSON.stringify([cfg.engine ?? "gpt-sovits", ttsEndpoint(cfg), source, prompt, source.startsWith("custom:") ? revision : 0]);
}
