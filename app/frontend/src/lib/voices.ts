import {PORTRAITS, type PortraitId} from "../../../contracts/portraits";
import type {components} from "../api/schema";
import type {TtsConfig} from "./types";

export type VoiceCatalog = components["schemas"]["VoiceCatalog"];
export type Voice = components["schemas"]["VoiceSummary"];

// Installation data is local to this launch. Only the player's choice belongs in a save.
let library: VoiceCatalog = {voices: [], portraits: {}};
export function voices() { return library; }

export function installVoices(data: VoiceCatalog) {
  const entries = Array.isArray(data?.voices) ? data.voices : [];
  const ids = new Set<string>(), duplicates = new Set<string>();
  for (const item of entries) {
    if (ids.has(item?.id)) duplicates.add(item?.id);
    ids.add(item?.id);
  }
  const languages = ["zh", "en", "ja"];
  const voices = entries.filter(v => typeof v?.id === "string" && /^[a-z][a-z0-9-]{0,47}$/.test(v.id)
    && !duplicates.has(v.id) && v.id !== "custom" && v.id !== "follow" && languages.includes(v.language)
    && languages.every(lang => typeof v.names?.[lang] === "string" && v.names[lang].trim()));
  const portraits: Record<string, string> = {};
  for (const id of PORTRAITS) {
    const key = data?.portraits?.[id];
    if (voices.some(v => v.id === key)) portraits[id] = key;
  }
  library = {voices, portraits};
}

/** Profiles written before the picker keep their original clip and exact transcript. */
export function voiceChoice(cfg: TtsConfig) {
  if (cfg.voiceChoice === undefined) return cfg.voice || cfg.prompt ? "custom" : "follow";
  return typeof cfg.voiceChoice === "string" ? cfg.voiceChoice : "";
}

export function presetFor(cfg: TtsConfig, portrait: PortraitId) {
  const selected = voiceChoice(cfg);
  const id = selected === "follow" ? library.portraits[portrait] : selected;
  return library.voices.find(v => v.id === id);
}
