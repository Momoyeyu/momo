import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { sameSpeechOrigin, referenceReplaced, ttsConfigured, ttsEndpoint, voiceKey, voiceSource } from "./asr";
import { defaults, normalize } from "./settingsSchema";
import { getSettings, subscribe, update } from "./store";
import type { TtsConfig } from "./types";
import { installVoices, presetFor, voiceChoice, type Voice } from "./voices";

// Exercise real in-memory subscriptions without loading a profile or saving edits.
vi.hoisted(() => { vi.stubGlobal("localStorage", undefined); });
vi.mock("../services/stateClient", () => ({ fetchState: vi.fn(), patchState: vi.fn(), putState: vi.fn() }));
afterAll(() => vi.unstubAllGlobals());

const fixture = (id: string): Voice => ({ id, language: "zh", names: { zh: id, ja: id, en: id } });
const base: TtsConfig = { url: "https://gpt.invalid", key: "g", voice: "", prompt: "" };
const imported = { ...base, voice: "first.wav", prompt: "  嗯…\n  次は？  " };

beforeEach(() => {
  installVoices({
    voices: [fixture("first"), fixture("second")],
    portraits: { "momo-k1": "first", "momo-k2": "second" },
  });
  update(defaults());
});

it.each([
  { voice: "", prompt: "", choice: "follow", source: "first" },
  { voice: imported.voice, prompt: "", choice: "custom", source: "custom:first.wav" },
  { voice: "", prompt: imported.prompt, choice: "custom", source: "" },
  { voice: imported.voice, prompt: imported.prompt, choice: "custom", source: "custom:first.wav" },
])("restores a legacy profile with voice '$voice' and prompt '$prompt'", ({ voice, prompt, choice, source }) => {
  const state = defaults();
  state.settings.tts = { ...base, voice, prompt };
  const cfg = normalize(state).settings.tts;
  expect(voiceChoice(cfg)).toBe(choice);
  expect(voiceSource(cfg)).toBe(source);
  expect(ttsConfigured(cfg)).toBe(Boolean(source));
  expect(cfg).toMatchObject({ voice, prompt });
});

it("updates the effective key in the same store notification and preserves an inactive import", () => {
  update({ settings: { ...getSettings(), tts: imported } });
  const select = (voiceChoice: string) => {
    const settings = getSettings();
    update({ settings: { ...settings, tts: { ...settings.tts, voiceChoice } } });
  };
  const current = () => voiceKey(getSettings().tts);
  const observed: string[] = [];
  const unsubscribe = subscribe(() => observed.push(current()));
  try {
    select("follow");
    expect(voiceSource(getSettings().tts)).toBe("first");
    const first = current();
    update({ avatarId: "momo-k2" });
    expect(voiceSource(getSettings().tts)).toBe("second");
    const second = current();
    expect(second).not.toBe(first);
    select("first");
    const fixed = current();
    expect(fixed).not.toBe(first);
    update({ avatarId: "momo-k1" });
    update({ avatarId: "momo-k2" });
    expect(observed).toEqual([first, second, fixed, fixed, fixed]);
    select("custom");
    expect(getSettings().tts).toMatchObject(imported);
    expect(voiceSource(getSettings().tts)).toBe("custom:first.wav");
    expect(current()).not.toBe(first);
    expect(current()).toBe(voiceKey(imported));
  } finally {
    unsubscribe();
  }
});

it("distinguishes a same-name import from a preset and invalidates a recording replaced in place", () => {
  const sameName = { ...imported, engine: "index-tts" as const, voice: "first" };
  const prior = voiceKey(sameName);
  expect(prior).not.toBe(voiceKey({ ...sameName, voiceChoice: "first" }));
  referenceReplaced();
  expect(voiceKey(sameName)).not.toBe(prior);
});

it("never substitutes a retained import or another recommendation for a missing selection", () => {
  expect(ttsConfigured({ ...base, voiceChoice: "custom" })).toBe(false);
  installVoices({ voices: [fixture("second")], portraits: { "momo-k2": "second" } });
  for (const choice of ["first", "follow", ""]) {
    const cfg = { ...imported, voiceChoice: choice };
    expect(presetFor(cfg, "momo-k1")).toBeUndefined();
    expect(voiceSource(cfg)).toBe("");
    expect(ttsConfigured(cfg)).toBe(false);
  }
  expect(ttsConfigured(imported)).toBe(true);
  expect(presetFor({ ...imported, voiceChoice: "follow" }, "momo-k2")?.id).toBe("second");
});

it("keys only the active engine, endpoint and applicable transcript", () => {
  const gpt = { ...imported, indexUrl: "https://index.invalid", indexKey: "i" };
  const index = { ...gpt, engine: "index-tts" as const };
  expect(ttsEndpoint(gpt)).toEqual({ url: gpt.url, key: "g" });
  expect(ttsEndpoint(index)).toEqual({ url: index.indexUrl, key: "i" });
  expect(ttsConfigured({ ...index, indexUrl: " " })).toBe(false);
  expect(ttsConfigured({ ...gpt, url: "" })).toBe(false);
  expect(ttsEndpoint({ ...base, engine: "index-tts" })).toEqual({ url: "", key: "" });
  expect(voiceKey(base)).not.toBe(voiceKey({ ...base, engine: "index-tts", indexUrl: base.url, indexKey: base.key }));
  expect(voiceKey(gpt)).toBe(voiceKey({ ...gpt, engine: "gpt-sovits", indexKey: "", indexUrl: "" }));
  expect(voiceKey(index)).toBe(voiceKey({ ...index, url: "", key: "", prompt: "" }));
  expect(voiceKey(index)).not.toBe(voiceKey({ ...index, indexKey: "changed" }));
  expect(voiceKey(gpt)).not.toBe(voiceKey({ ...gpt, prompt: "changed" }));
  expect(voiceKey({ ...gpt, voiceChoice: "second" })).toBe(voiceKey({ ...base, voiceChoice: "second" }));
});

it.each([
  ["https://tts.invalid/path", true], ["HTTPS://TTS.invalid:443/gpt", true],
  ["http://tts.invalid/", false], ["https://tts.invalid:8443/", false],
  ["https://tts.invalid.example/", false], ["https://else.invalid/", false],
  ["https://else.invalid@tts.invalid", false], ["https://tts.invalid@else.invalid", false],
  ["https://tts.invalid\\@else.invalid", false], ["https://tts.invalid\t/path", false],
  ["https://", false], ["", false],
] as const)("handles credential origin %s", (url, allowed) => {
  expect(sameSpeechOrigin("https://tts.invalid/gpt", url)).toBe(allowed);
});
