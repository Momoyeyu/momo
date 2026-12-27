import {ttsEndpoint, voiceSource} from "../lib/asr";
import type {TtsConfig} from "../lib/types";

export const AUDIO_GRACE_MS = 1500;
type Timing = { source: string; floor: number; perCharacter: number };
let last: Timing | undefined;

// Only time-to-first-PCM matters. A streaming engine can return its first
// syllable quickly even when the last one takes several seconds to synthesize.
function source(voice: TtsConfig) {
  return JSON.stringify([voice.engine, ttsEndpoint(voice).url, voiceSource(voice)]);
}

export function observeFirstAudio(voice: TtsConfig, text: string, elapsed: number) {
  if (!Number.isFinite(elapsed) || elapsed < 0) return;
  const id = source(voice);
  const prior = last?.source === id ? last : undefined;
  // Cap a cold load so one startup cannot turn a network outage into a long
  // wait. Estimate a fixed cost and a variable part in characters of speech.
  const ms = Math.min(5200, elapsed);
  const cost = Math.min(210, ms * .68 / Math.max(5, Array.from(text).length));
  last = {
    source: id,
    floor: Math.max(ms * .55, (prior?.floor ?? 0) * .78),
    perCharacter: Math.max(cost, (prior?.perCharacter ?? 0) * .85),
  };
}

export function firstAudioBudget(voice: TtsConfig, text: string): number {
  // A complete-WAV provider cannot signal readiness until the full line
  // exists. Keep the existing safety window, including on first connection.
  // Faster providers still advance immediately when their audio drains.
  if (voice.engine === "index-tts") return 12_000;
  if (last?.source !== source(voice)) return AUDIO_GRACE_MS;
  const expected = last.floor + last.perCharacter * Array.from(text).length;
  return Math.max(AUDIO_GRACE_MS, Math.min(12_000, Math.ceil(expected * 1.25 + 350)));
}

export function forgetVoiceTiming() {
  last = undefined;
}
