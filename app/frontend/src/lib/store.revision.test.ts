import { afterEach, expect, it, vi } from "vitest";
import { defaults } from "./settingsSchema";
import { fetchState, patchState, putState, type StateSnapshot } from "../services/stateClient";
import type { McpExtension, TtsConfig } from "./types";

vi.mock("../services/stateClient", () => ({ fetchState: vi.fn(), patchState: vi.fn(), putState: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.resetModules();
});

function snapshot(revision: number, changes: Partial<ReturnType<typeof defaults>["settings"]["general"]> = {}) {
  const state = defaults();
  state.settings.llm.key = "fixture-secret";
  state.settings.tts.indexKey = "fixture-voice-secret";
  Object.assign(state.settings.general, changes);
  return { state, revision };
}

function extension(name: string): McpExtension {
  return {
    name, transport: "http", enabled: true, command: "", endpoint: "https://fixture.test/mcp",
    headers: { Authorization: "fixture-mcp-secret" }, args: [], env: {},
  };
}

async function editor(initial?: StateSnapshot, oldCache?: object, pending?: object) {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  if (oldCache) storage.set("momo-web.v1", JSON.stringify(oldCache));
  if (pending) storage.set("momo-general.pending.v1", JSON.stringify(pending));
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  let event!: (value: { revision: number }) => void;
  vi.stubGlobal("window", {
    momoDesktop: {
      onSettingsChanged(listener: typeof event) {
        event = listener;
        return () => {};
      },
    },
  });
  const store = await import("./store");
  if (initial) {
    vi.mocked(fetchState).mockResolvedValueOnce(initial);
    await store.bootPersist();
  }
  return { store, storage, announce: (revision: number) => event({ revision }) };
}

function editVoice(store: typeof import("./store"), changes: Partial<TtsConfig>) {
  const settings = store.getSettings();
  store.update({ settings: { ...settings, tts: { ...settings.tts, ...changes } } });
}

async function webEditor(initial: StateSnapshot) {
  const { store } = await editor();
  vi.stubGlobal("window", {});
  vi.mocked(fetchState).mockResolvedValueOnce(initial);
  await store.bootPersist();
  return store;
}

it.each([["en-US", "en"], ["ja", "ja"], ["zh-Hant", "zh"]])(
  "keeps the %s loading language through a blank first meeting without saving it",
  async (language, expected) => {
    vi.stubGlobal("navigator", { language });
    const empty = { state: {}, revision: 0 };
    const { store } = await editor(empty);
    expect(store.getSettings().general).toMatchObject({ lang: expected, chatLang: "auto" });
    vi.mocked(fetchState).mockResolvedValueOnce(empty);
    await store.refreshSettings();
    await store.flushPendingState();
    expect(store.getSettings().general.lang).toBe(expected);
    expect(patchState).not.toHaveBeenCalled();
    expect(putState).not.toHaveBeenCalled();
  },
);

it("gives a saved profile priority over the device and the loading cache", async () => {
  vi.stubGlobal("navigator", { language: "en-US" });
  const { store } = await editor(snapshot(4, { lang: "ja", chatLang: "zh" }), { settings: { general: { lang: "zh" } } });
  expect(store.getSettings().general).toMatchObject({ lang: "ja", chatLang: "zh" });
  expect(patchState).not.toHaveBeenCalled();
});

it("retries a pending choice even when it matches the cached loading language", async () => {
  vi.stubGlobal("navigator", { language: "en-US" });
  vi.mocked(patchState).mockResolvedValueOnce(1);
  const { storage, store } = await editor(
    { state: {}, revision: 0 }, { settings: { general: { lang: "ja" } } }, { lang: "ja" },
  );
  expect(store.getSettings().general.lang).toBe("ja");
  await store.flushPendingState();
  expect(patchState).toHaveBeenCalledExactlyOnceWith(0, { general: { lang: "ja" } });
  expect(storage.get("momo-general.pending.v1")).toBe("{}");
});

it("a stale setup read cannot replace a newer settings revision", async () => {
  const { store } = await editor(snapshot(8, {lang:"en"}));
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(7, {lang:"ja"}));
  expect(await store.refreshSettings(new AbortController().signal)).toBe(false);
  expect(store.getSettings().general.lang).toBe("en");
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(9, {lang:"ja"}));
  expect(await store.refreshSettings()).toBe(true);
  expect(store.getSettings().general.lang).toBe("ja");
});

it("coalesces slider changes, writes only edited fields and ignores the acknowledgment echo", async () => {
  const current = snapshot(12);
  current.state.settings.extensions = [extension("installed")];
  const { store, storage, announce } = await editor(current);
  await vi.advanceTimersByTimeAsync(1000);
  expect(putState).not.toHaveBeenCalled();
  expect(patchState).not.toHaveBeenCalled();
  vi.mocked(patchState).mockImplementationOnce(async () => {
    announce(13);
    return 13;
  });
  for (let volume = 0; volume <= 99; volume++) store.updateGeneral({ voiceVolume: volume });
  store.updateGeneral({ voiceMuted: true });
  await vi.advanceTimersByTimeAsync(300);
  announce(12);
  announce(13);
  await store.flushPendingState();
  expect(fetchState).toHaveBeenCalledTimes(1);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(12, { general: { voiceVolume: 99, voiceMuted: true } });
  expect(storage.get("momo-general.pending.v1")).toBe("{}");
  expect(Array.from(storage.values()).join("")).not.toContain("fixture");
  expect(store.getSettings().llm.key).toBe("fixture-secret");
});

it("subscribes before the first read and folds notifications that race with launch", async () => {
  const { store, announce } = await editor();
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(9, { lang: "ja" }));
  const boot = store.bootPersist();
  announce(3);
  announce(9);
  await boot;
  await store.flushPendingState();
  expect(store.getSettings().general.lang).toBe("ja");
  expect(fetchState).toHaveBeenCalledTimes(2);
  expect(patchState).not.toHaveBeenCalled();
});

it("rebases a stale edit on newer language, model and avatar data without overwriting them", async () => {
  const { store } = await editor(snapshot(3));
  const concurrent = snapshot(4, { lang: "en" });
  concurrent.state.settings.llm.key = "new-secret";
  concurrent.state.avatarId = "momo-k2";
  vi.mocked(fetchState).mockResolvedValueOnce(concurrent);
  vi.mocked(patchState).mockResolvedValueOnce("conflict").mockResolvedValueOnce(5);
  store.updateGeneral({ textSpeed: 23 });
  await store.flushPendingState();
  expect(store.getSettings().llm.key).toBe("new-secret");
  expect(store.getSettings().general).toMatchObject({ textSpeed: 23, lang: "en" });
  expect(store.getAvatarId()).toBe("momo-k2");
  expect(patchState).toHaveBeenNthCalledWith(1, 3, { general: { textSpeed: 23 } });
  expect(patchState).toHaveBeenNthCalledWith(2, 4, { general: { textSpeed: 23 } });
});

it("projects a chat receipt immediately while independent MCP and manual edits are pending", async () => {
  const initial = snapshot(4);
  initial.state.settings.extensions = [extension("first")];
  const { store, announce } = await editor(initial);
  const turn = await store.beginChatSettings();
  const manual = { ...extension("first"), enabled: false };
  store.update({ settings: { ...store.getSettings(), extensions: [manual] } });
  store.updateGeneral({ musicVolume: 86 });
  store.updateGeneral({ musicVolume: 22 });
  announce(5);
  await turn.apply({ t: "settings_changed", patch: { general: { voiceMuted: true, musicVolume: 57 }, avatarId: "momo-k2" } });
  expect(store.getAvatarId()).toBe("momo-k2");
  expect(store.getSettings().general).toMatchObject({ voiceMuted: true, musicVolume: 22 });
  const next = structuredClone(initial);
  next.revision = 6;
  next.state.avatarId = "momo-k2";
  Object.assign(next.state.settings.general, { voiceMuted: true, musicVolume: 57 });
  next.state.settings.extensions.push(extension("from-model"));
  vi.mocked(fetchState).mockResolvedValueOnce(next);
  announce(6);
  await turn.apply({ t: "settings_changed", patch: {}, extensionsChanged: true });
  await vi.advanceTimersByTimeAsync(500);
  expect(patchState).not.toHaveBeenCalled();
  vi.mocked(patchState).mockResolvedValueOnce(7);
  turn.close();
  await store.flushPendingState();
  const merged = [manual, extension("from-model")];
  expect(store.getSettings().extensions).toEqual(merged);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(6, { general: { musicVolume: 22 }, extensions: merged });
});

it("never rewrites a restored profile from a late UI update", async () => {
  const { store, announce } = await editor(snapshot(8));
  await store.pausePersistence();
  announce(9);
  store.updateGeneral({ voiceVolume: 23 });
  await vi.advanceTimersByTimeAsync(5000);
  expect(fetchState).toHaveBeenCalledTimes(1);
  expect(patchState).not.toHaveBeenCalled();
  expect(putState).not.toHaveBeenCalled();
});

it("retains pending fields after an interrupted acknowledgment and retries against a fresh snapshot", async () => {
  const { store, storage } = await editor(snapshot(9));
  vi.mocked(patchState).mockResolvedValueOnce(null);
  store.updateGeneral({ voiceMuted: true });
  await expect(store.flushPendingState()).rejects.toThrow("Could not save");
  expect(storage.get("momo-general.pending.v1")).toContain("voiceMuted");
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(10, { voiceMuted: true, musicMuted: true }));
  const turn = await store.beginChatSettings();
  turn.close();
  expect(patchState).toHaveBeenCalledTimes(1);
  expect(store.getSettings().general).toMatchObject({ voiceMuted: true, musicMuted: true });
  expect(storage.get("momo-general.pending.v1")).toBe("{}");
});

it("migrates a legacy local document only into an empty profile and removes credentials after acknowledgment", async () => {
  const legacy = snapshot(2, { lang: "ja" }).state;
  vi.mocked(patchState).mockResolvedValueOnce(1);
  const { store, storage } = await editor({ state: {}, revision: 0 }, legacy);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(0, expect.objectContaining({
    general: { lang: "ja" }, llm: legacy.settings.llm, tts: legacy.settings.tts,
  }));
  expect(store.getSettings().llm.key).toBe(legacy.settings.llm.key);
  expect(storage.get("momo-web.v1")).toBe(JSON.stringify({ settings: { general: { lang: "ja" } } }));
});

it("migrates a legacy voice on the first successful read after an offline launch", async () => {
  const legacy = snapshot(1, { lang: "ja" }).state;
  Object.assign(legacy.settings.tts, { voice: "legacy.wav", prompt: "legacy transcript" });
  const { store, storage } = await editor(undefined, legacy);
  vi.mocked(fetchState).mockResolvedValueOnce(null).mockResolvedValueOnce({ state: {}, revision: 0 });
  await store.bootPersist();
  let confirm!: (version: number) => void;
  vi.mocked(patchState).mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
  const flushing = store.flushSettingsRevision();
  await vi.advanceTimersByTimeAsync(0);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(0, expect.objectContaining({
    llm: legacy.settings.llm, tts: legacy.settings.tts,
  }));
  expect(JSON.parse(storage.get("momo-web.v1")!)).toEqual(legacy);
  confirm(1);
  expect(await flushing).toBe(1);
  expect(store.getSettings().tts).toEqual(legacy.settings.tts);
  expect(JSON.parse(storage.get("momo-web.v1")!)).toEqual({ settings: { general: { lang: "ja" } } });
});

it("uses an existing core profile when the first successful read follows a launch failure", async () => {
  const legacy = snapshot(1).state;
  Object.assign(legacy.settings.tts, { voice: "legacy.wav", prompt: "legacy transcript" });
  const { store, storage } = await editor(undefined, legacy);
  const core = snapshot(4, { lang: "en" });
  core.state.settings.tts.voiceChoice = "follow";
  vi.mocked(fetchState).mockResolvedValueOnce(null).mockResolvedValueOnce(core);
  await store.bootPersist();
  expect(await store.flushSettingsRevision()).toBe(4);
  expect(store.getSettings().tts).toEqual(core.state.settings.tts);
  expect(storage.get("momo-web.v1")).not.toContain("legacy");
  expect(patchState).not.toHaveBeenCalled();
  expect(putState).not.toHaveBeenCalled();
});

it("keeps the legacy document across an offline edit and a lost migration receipt", async () => {
  const legacy = snapshot(1).state;
  Object.assign(legacy.settings.tts, { voice: "legacy.wav", prompt: "legacy transcript" });
  const { store, storage } = await editor(undefined, legacy);
  vi.mocked(fetchState).mockResolvedValueOnce(null).mockResolvedValueOnce({ state: {}, revision: 0 });
  await store.bootPersist();
  store.updateGeneral({ textSpeed: 18 });
  vi.mocked(patchState).mockResolvedValueOnce(null);
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(JSON.parse(storage.get("momo-web.v1")!)).toEqual(legacy);
  expect(store.getSettings().tts).toEqual(legacy.settings.tts);
  vi.mocked(fetchState).mockResolvedValueOnce({ state: store.getState(), revision: 1 });
  expect(await store.flushSettingsRevision()).toBe(1);
  expect(patchState).toHaveBeenCalledTimes(1);
  expect(storage.get("momo-web.v1")).not.toContain("legacy");
});

it("does not replace the logged-in model until the first-meeting save succeeds", async () => {
  const { store, storage } = await editor(snapshot(1));
  const candidate = { ...store.getSettings().llm, key: "candidate-secret" };
  vi.mocked(fetchState).mockResolvedValue(snapshot(1));
  vi.mocked(patchState).mockResolvedValueOnce("conflict").mockResolvedValueOnce(2);
  const signal = new AbortController().signal;
  await expect(store.saveModelConnection(candidate, signal)).rejects.toThrow();
  expect(store.getSettings().llm.key).toBe("fixture-secret");
  await store.saveModelConnection(candidate, signal);
  expect(store.getSettings().llm.key).toBe("candidate-secret");
  expect(patchState).toHaveBeenLastCalledWith(1, { llm: candidate }, signal);
  expect(Array.from(storage.values()).join("")).not.toContain("secret");
});

it.each(["builtin", "old-import", "momo-k2"])("projects legacy selection %s without a registration write", async avatarId => {
  const legacy = snapshot(11);
  Object.assign(legacy.state, { avatars: [{ id: avatarId, name: "retired" }], avatarId });
  const { store } = await editor(legacy);
  await store.flushPendingState();
  expect(store.getAvatarId()).toBe(avatarId === "momo-k2" ? "momo-k2" : "momo-k1");
  expect(store.getState()).not.toHaveProperty("avatars");
  expect(store.getSettings().llm.key).toBe("fixture-secret");
  expect(patchState).not.toHaveBeenCalled();
  expect(putState).not.toHaveBeenCalled();
});

it("only commits a built-in ID and ignores untrusted IDs in settings receipts", async () => {
  const { store } = await editor(snapshot(12));
  vi.mocked(patchState).mockResolvedValueOnce(13);
  store.update({ avatarId: "momo-k2" });
  await store.flushPendingState();
  expect(patchState).toHaveBeenCalledExactlyOnceWith(12, { avatarId: "momo-k2" });
  const invalid = JSON.parse('{"avatarId":"unknown"}');
  expect(() => store.update(invalid)).toThrow();
  const turn = await store.beginChatSettings();
  await turn.apply({ t: "settings_changed", patch: invalid });
  turn.close();
  expect(store.getAvatarId()).toBe("momo-k2");
});

it("persists microphone off without waiting for autosave or local storage", async () => {
  const { store } = await editor(snapshot(8, { microphoneEnabled: true }));
  vi.stubGlobal("localStorage", { setItem() { throw new Error("Storage unavailable"); } });
  vi.mocked(patchState).mockResolvedValueOnce(9);
  store.updateGeneral({ microphoneEnabled: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(8, { general: { microphoneEnabled: false } });
  await vi.advanceTimersByTimeAsync(300);
  expect(patchState).toHaveBeenCalledTimes(1);
});

it("closes the microphone during a turn without publishing unrelated drafts", async () => {
  const { store, storage } = await editor(snapshot(3, { microphoneEnabled: true }));
  const turn = await store.beginChatSettings();
  store.updateGeneral({ textSpeed: 91 });
  vi.mocked(patchState).mockResolvedValueOnce(4);
  store.updateGeneral({ microphoneEnabled: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(3, { general: { microphoneEnabled: false } });
  expect(JSON.parse(storage.get("momo-general.pending.v1")!)).toEqual({ textSpeed: 91 });
  vi.mocked(patchState).mockResolvedValueOnce(5);
  turn.close();
  await store.flushPendingState();
  expect(patchState).toHaveBeenNthCalledWith(2, 4, { general: { textSpeed: 91 } });
});

it("keeps a newer mic choice and a model edit when an off receipt arrives late", async () => {
  const { store, storage } = await editor(snapshot(1, { microphoneEnabled: true }));
  const turn = await store.beginChatSettings();
  let acknowledge!: (revision: number) => void;
  vi.mocked(patchState).mockReturnValueOnce(new Promise(resolve => { acknowledge = resolve; }));
  store.updateGeneral({ microphoneEnabled: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(patchState).toHaveBeenCalledTimes(1);
  store.updateGeneral({ microphoneEnabled: true });
  await turn.apply({ t: "settings_changed", patch: { general: { musicMuted: true } } });
  vi.mocked(fetchState).mockResolvedValue(snapshot(3, { microphoneEnabled: false, musicMuted: true }));
  acknowledge(2);
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(storage.get("momo-general.pending.v1")!)).toEqual({ microphoneEnabled: true });
  expect(store.getSettings().general).toMatchObject({ microphoneEnabled: true, musicMuted: true });
  vi.mocked(patchState).mockResolvedValueOnce(4);
  turn.close();
  await store.flushPendingState();
  expect(patchState).toHaveBeenNthCalledWith(2, 3, { general: { microphoneEnabled: true } });
});

it("leaves a replacement profile alone when the microphone is stopped during restore", async () => {
  const { store } = await editor(snapshot(2, { microphoneEnabled: true }));
  await store.pausePersistence();
  store.updateGeneral({ microphoneEnabled: false });
  await vi.advanceTimersByTimeAsync(500);
  expect(patchState).not.toHaveBeenCalled();
});

it("rechecks the switch after a conflict before sending another microphone patch", async () => {
  const { store } = await editor(snapshot(10, { microphoneEnabled: true }));
  const turn = await store.beginChatSettings();
  vi.mocked(patchState).mockResolvedValueOnce("conflict");
  let refresh!: (value: StateSnapshot) => void;
  vi.mocked(fetchState).mockReturnValueOnce(new Promise(resolve => { refresh = resolve; }));
  store.updateGeneral({ microphoneEnabled: false });
  await vi.advanceTimersByTimeAsync(0);
  store.updateGeneral({ microphoneEnabled: true });
  refresh(snapshot(11, { microphoneEnabled: true, voiceVolume: 32 }));
  await vi.advanceTimersByTimeAsync(0);
  turn.close();
  await store.flushPendingState();
  expect(store.getSettings().general).toMatchObject({ microphoneEnabled: true, voiceVolume: 32 });
  expect(patchState).toHaveBeenCalledExactlyOnceWith(10, { general: { microphoneEnabled: false } });
});

it("an older turn read cannot re-enable a microphone after the save receipt", async () => {
  const { store } = await editor(snapshot(4, { microphoneEnabled: true }));
  const turn = await store.beginChatSettings();
  let release!: (value: StateSnapshot) => void;
  vi.mocked(fetchState).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const reading = turn.reconcile();
  vi.mocked(patchState).mockResolvedValueOnce(5);
  store.updateGeneral({ microphoneEnabled: false });
  await vi.advanceTimersByTimeAsync(0);
  release(snapshot(4, { microphoneEnabled: true }));
  await reading;
  turn.close();
  await store.flushPendingState();
  expect(store.getSettings().general.microphoneEnabled).toBe(false);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(4, { general: { microphoneEnabled: false } });
});

it("recovers a lost microphone receipt without repeating the write", async () => {
  const { store, storage } = await editor(snapshot(4, { microphoneEnabled: true }));
  vi.mocked(patchState).mockResolvedValueOnce(null);
  store.updateGeneral({ microphoneEnabled: false });
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(storage.get("momo-general.pending.v1")!)).toEqual({ microphoneEnabled: false });
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(5, { microphoneEnabled: false, voiceVolume: 42 }));
  await store.flushPendingState();
  expect(patchState).toHaveBeenCalledExactlyOnceWith(4, { general: { microphoneEnabled: false } });
  expect(store.getSettings().general).toMatchObject({ microphoneEnabled: false, voiceVolume: 42 });
  expect(storage.get("momo-general.pending.v1")).toBe("{}");
});

it("cannot confirm a queued voice edit while a turn owns persistence", async () => {
  const { store } = await editor(snapshot(4));
  const turn = await store.beginChatSettings();
  editVoice(store, { voiceChoice: "follow" });
  await expect(store.flushPendingState()).rejects.toThrow("Could not save");
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(patchState).not.toHaveBeenCalled();
  turn.close();
  vi.mocked(patchState).mockResolvedValueOnce(5);
  expect(await store.flushSettingsRevision()).toBe(5);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(4, { tts: store.getSettings().tts });
});

it("drains edits made after a save starts, including the last debounced choice", async () => {
  const { store } = await editor(snapshot(1));
  let finish!: (version: number) => void;
  vi.mocked(patchState).mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(3);
  editVoice(store, { voiceChoice: "first" });
  const saving = store.flushPendingState();
  await vi.advanceTimersByTimeAsync(0);
  editVoice(store, { voiceChoice: "second" });
  editVoice(store, { voiceChoice: "third" });
  finish(2);
  await saving;
  expect(patchState).toHaveBeenCalledTimes(2);
  expect(patchState).toHaveBeenLastCalledWith(2, { tts: expect.objectContaining({ voiceChoice: "third" }) });
  expect(await store.flushSettingsRevision()).toBe(3);
});

it("rebases a voice choice on the newest imported clip without replacing either service", async () => {
  const { store } = await editor(snapshot(7));
  const concurrent = snapshot(8);
  Object.assign(concurrent.state.settings.tts, {
    voice: "new.wav", referenceVersion: "new", prompt: "new script",
    url: "https://gpt.invalid", key: "remote-gpt", indexUrl: "https://index.invalid", indexKey: "remote-index",
  });
  vi.mocked(fetchState).mockResolvedValueOnce(concurrent);
  vi.mocked(patchState).mockResolvedValueOnce("conflict").mockResolvedValueOnce(9);
  editVoice(store, { voiceChoice: "manual" });
  await store.flushPendingState();
  const merged = { ...concurrent.state.settings.tts, voiceChoice: "manual" };
  expect(patchState).toHaveBeenLastCalledWith(8, { tts: merged });
  expect(store.getSettings().tts).toEqual(merged);
});

it.each([
  { name: "updated transcript", edit: { prompt: "typed" }, remote: {}, want: { prompt: "typed" } },
  { name: "engine", edit: { engine: "index-tts" as const }, remote: { indexKey: "theirs" }, want: { engine: "index-tts" } },
  { name: "same filename, new version", edit: { prompt: "typed" }, remote: { referenceVersion: "v2", prompt: "theirs" }, want: {} },
  { name: "new file", edit: { prompt: "typed" }, remote: { voice: "other.wav", prompt: "theirs" }, want: {} },
  { name: "local import", edit: { voice: "local.wav", referenceVersion: "v3", prompt: "mine" }, remote: { prompt: "theirs" },
    want: { voice: "local.wav", referenceVersion: "v3", prompt: "mine" } },
  { name: "service URL", edit: { url: "https://local.invalid" }, remote: { key: "theirs" },
    want: { url: "https://local.invalid", key: "gpt" } },
  { name: "service key", edit: { indexKey: "mine" }, remote: { indexUrl: "https://remote.invalid" },
    want: { indexKey: "mine", indexUrl: "https://index.invalid" } },
])("keeps a remote voice choice and pairs the $name with the correct data", async ({ edit, remote, want }) => {
  const initial = snapshot(10);
  Object.assign(initial.state.settings.tts, {
    voice: "clip.wav", referenceVersion: "v1", prompt: "before", voiceChoice: "custom",
    url: "https://gpt.invalid", key: "gpt", indexUrl: "https://index.invalid", indexKey: "index",
  });
  const { store } = await editor(initial);
  const concurrent = snapshot(11);
  Object.assign(concurrent.state.settings.tts, initial.state.settings.tts, { voiceChoice: "manual" }, remote);
  vi.mocked(fetchState).mockResolvedValueOnce(concurrent);
  vi.mocked(patchState).mockResolvedValueOnce("conflict").mockResolvedValueOnce(12);
  editVoice(store, edit);
  await store.flushPendingState();
  const merged = { ...concurrent.state.settings.tts, ...want };
  expect(store.getSettings().tts).toEqual(merged);
  if (Object.keys(want).length) expect(patchState).toHaveBeenLastCalledWith(11, { tts: merged });
  else expect(patchState).toHaveBeenCalledTimes(1);
});

it("reads a turn's new speech revision without publishing unrelated local drafts", async () => {
  const { store, announce } = await editor(snapshot(4));
  const turn = await store.beginChatSettings();
  store.updateGeneral({ textSpeed: 12 });
  await turn.apply({ t: "settings_changed", patch: { general: { musicVolume: 14 } } });
  announce(5);
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(5, { musicVolume: 14 }));
  expect(await store.flushSettingsRevision()).toBe(5);
  expect(store.getSettings().general).toMatchObject({ textSpeed: 12, musicVolume: 14 });
  store.update({ avatarId: "momo-k2" });
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(patchState).not.toHaveBeenCalled();
  turn.close();
  vi.mocked(patchState).mockResolvedValueOnce(6);
  expect(await store.flushSettingsRevision()).toBe(6);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(5, { general: { textSpeed: 12 }, avatarId: "momo-k2" });
});

it("follows advancing turn notifications but refuses to confirm a stalled revision", async () => {
  const { store, announce } = await editor(snapshot(1));
  const turn = await store.beginChatSettings();
  announce(2);
  vi.mocked(fetchState)
    .mockImplementationOnce(async () => { announce(3); return snapshot(2); })
    .mockResolvedValueOnce(snapshot(3));
  expect(await store.flushSettingsRevision()).toBe(3);
  announce(4);
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(3));
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(fetchState).toHaveBeenCalledTimes(4);
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(4));
  expect(await store.flushSettingsRevision()).toBe(4);
  turn.close();
  expect(patchState).not.toHaveBeenCalled();
});

it("rejects speech during a profile swap and recovers only after resuming", async () => {
  const { store } = await editor(snapshot(2));
  const resume = await store.pausePersistence();
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  editVoice(store, { voiceChoice: "manual" });
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(patchState).not.toHaveBeenCalled();
  resume();
  vi.mocked(patchState).mockResolvedValueOnce(3);
  expect(await store.flushSettingsRevision()).toBe(3);
});

it("recovers an interrupted speech save against a fresh read without repeating an accepted patch", async () => {
  const { store } = await editor(snapshot(2));
  editVoice(store, { voiceChoice: "manual" });
  vi.mocked(patchState).mockResolvedValueOnce(null);
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  const latest = snapshot(3);
  latest.state.settings.tts.voiceChoice = "manual";
  vi.mocked(fetchState).mockResolvedValueOnce(latest);
  expect(await store.flushSettingsRevision()).toBe(3);
  expect(patchState).toHaveBeenCalledTimes(1);
});

it("keeps a switch back to the old choice when the first save loses its receipt", async () => {
  const initial = snapshot(3);
  initial.state.settings.tts.voiceChoice = "custom";
  const { store } = await editor(initial);
  let finish!: () => void;
  vi.mocked(patchState).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(null); })).mockResolvedValueOnce(5);
  editVoice(store, { voiceChoice: "manual" });
  const saving = store.flushSettingsRevision();
  await vi.advanceTimersByTimeAsync(0);
  editVoice(store, { voiceChoice: "custom" });
  const latest = snapshot(4);
  Object.assign(latest.state.settings.tts, { voiceChoice: "manual", voice: "new.wav", prompt: "new words" });
  vi.mocked(fetchState).mockResolvedValueOnce(latest);
  finish();
  expect(await saving).toBe(5);
  expect(patchState).toHaveBeenLastCalledWith(4, { tts: { ...latest.state.settings.tts, voiceChoice: "custom" } });
});

it.each([
  { host: "desktop", edit: { url: "https://b.invalid" } },
  { host: "web", edit: { url: "https://b.invalid" } },
  { host: "desktop", edit: { key: "key-b", indexKey: "index-key-b" } },
  { host: "web", edit: { engine: "index-tts" as const, indexUrl: "https://index-b.invalid" } },
  { host: "desktop", edit: { prompt: "temporary transcript" } },
  { host: "web", edit: { voice: "other.wav", referenceVersion: "v2", prompt: "other script" } },
])("preserves the undo of $edit on $host after the first write loses its receipt", async ({host, edit}) => {
  const initial = snapshot(1);
  const original = Object.assign(initial.state.settings.tts, {
    voiceChoice: "custom", voice: "private.wav", referenceVersion: "v1", prompt: "original script",
    url: "https://a.invalid", key: "key-a", indexUrl: "https://index-a.invalid",
  });
  const store = host === "web" ? await webEditor(initial) : (await editor(initial)).store;
  let loseReceipt!: () => void;
  vi.mocked(patchState).mockReturnValueOnce(new Promise(resolve => { loseReceipt = () => resolve(null); })).mockResolvedValueOnce(3);
  editVoice(store, edit);
  const saving = store.flushSettingsRevision();
  await vi.advanceTimersByTimeAsync(0);
  expect(patchState).toHaveBeenCalledExactlyOnceWith(1, { tts: { ...original, ...edit } });
  editVoice(store, original);
  const applied = snapshot(2);
  Object.assign(applied.state.settings.tts, original, edit);
  vi.mocked(fetchState).mockResolvedValueOnce(applied);
  loseReceipt();
  expect(await saving).toBe(3);
  expect(patchState).toHaveBeenLastCalledWith(2, { tts: original });
  expect(store.getSettings().tts).toEqual(original);
  // A subsequent independent edit must win once the undo was acknowledged.
  vi.mocked(fetchState).mockResolvedValueOnce({ ...applied, revision: 4 });
  await store.refreshSettings();
  expect(store.getSettings().tts).toEqual(applied.state.settings.tts);
});

it.each(["custom", "manual", undefined])("an unrelated portrait draft leaves %s speech usable", async voiceChoice => {
  const initial = snapshot(1);
  Object.assign(initial.state.settings.tts, { voiceChoice, voice: "fixture.wav" });
  const { store } = await editor(initial);
  const turn = await store.beginChatSettings();
  store.update({ avatarId: "momo-k2" });
  expect(await store.flushSettingsRevision()).toBe(1);
  editVoice(store, { url: "https://draft.invalid" });
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(patchState).not.toHaveBeenCalled();
  turn.close();
});

it("discards a transcript undo when the remote clip changes under the same name", async () => {
  const initial = snapshot(1);
  Object.assign(initial.state.settings.tts, { voice: "clip.wav", referenceVersion: "v1", prompt: "original" });
  const { store } = await editor(initial);
  editVoice(store, { prompt: "temporary" });
  editVoice(store, { prompt: "original" });
  for (const revision of [2, 3]) {
    const next = snapshot(revision);
    Object.assign(next.state.settings.tts, { voice: "clip.wav", referenceVersion: "v2", prompt: "remote " + revision });
    vi.mocked(fetchState).mockResolvedValueOnce(next);
    await store.refreshSettings();
    expect(store.getSettings().tts).toEqual(next.state.settings.tts);
  }
  expect(await store.flushSettingsRevision()).toBe(3);
  expect(patchState).not.toHaveBeenCalled();
});

it("bounds repeated conflicts and retries against the current revision on a later request", async () => {
  const { store } = await editor(snapshot(1));
  editVoice(store, { voiceChoice: "manual" });
  vi.mocked(patchState).mockResolvedValue("conflict");
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(2)).mockResolvedValueOnce(snapshot(3));
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(patchState).toHaveBeenCalledTimes(3);
  vi.mocked(fetchState).mockResolvedValueOnce(null);
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(patchState).toHaveBeenCalledTimes(3);
  vi.mocked(fetchState).mockResolvedValueOnce(snapshot(5));
  vi.mocked(patchState).mockResolvedValueOnce(6);
  expect(await store.flushSettingsRevision()).toBe(6);
  expect(patchState).toHaveBeenLastCalledWith(5, { tts: expect.objectContaining({ voiceChoice: "manual" }) });
});

it("waits for a more recent notification that arrives during the speech save", async () => {
  const { store, announce } = await editor(snapshot(1));
  let finish!: (value: StateSnapshot) => void;
  vi.mocked(fetchState).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  vi.mocked(patchState).mockImplementationOnce(async () => { announce(3); return 2; });
  editVoice(store, { voiceChoice: "manual" });
  let confirmed = false;
  const result = store.flushSettingsRevision().then(revision => { confirmed = true; return revision; });
  await vi.advanceTimersByTimeAsync(0);
  expect(confirmed).toBe(false);
  const newer = snapshot(3);
  newer.state.settings.tts.voiceChoice = "remote";
  finish(newer);
  expect(await result).toBe(3);
  expect(store.getSettings().tts.voiceChoice).toBe("remote");
});

it("a delayed PATCH receipt cannot roll back a newer observed voice and revision", async () => {
  const { store } = await editor(snapshot(1));
  let finish!: (version: number) => void;
  vi.mocked(patchState).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  editVoice(store, { voiceChoice: "manual" });
  const saving = store.flushSettingsRevision();
  await vi.advanceTimersByTimeAsync(0);
  const newer = snapshot(3);
  newer.state.settings.tts.voiceChoice = "remote";
  vi.mocked(fetchState).mockResolvedValueOnce(newer);
  await store.refreshSettings();
  finish(2);
  expect(await saving).toBe(3);
  expect(store.getSettings().tts.voiceChoice).toBe("remote");
  expect(patchState).toHaveBeenCalledTimes(1);
});

it("distinguishes an unreadable profile from a successful unversioned save", async () => {
  const { store } = await editor();
  vi.mocked(fetchState).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
  await store.bootPersist();
  await expect(store.flushSettingsRevision()).rejects.toThrow("Could not save");
  expect(putState).not.toHaveBeenCalled();
  vi.mocked(fetchState).mockResolvedValueOnce({ state: snapshot(1).state, revision: null });
  vi.mocked(putState).mockResolvedValueOnce(true);
  editVoice(store, { voiceChoice: "manual" });
  expect(await store.flushSettingsRevision()).toBeNull();
  expect(putState).toHaveBeenCalledExactlyOnceWith(store.getState());
});

it("rebases on a smaller standalone content digest and accepts a smaller PATCH result", async () => {
  const store = await webEditor(snapshot(100));
  const remote = snapshot(4, { microphoneEnabled: true });
  Object.assign(remote.state.settings.tts, { voice: "changed.wav", referenceVersion: "v2", prompt: "theirs" });
  vi.mocked(fetchState).mockResolvedValueOnce(remote);
  vi.mocked(patchState).mockResolvedValueOnce("conflict").mockResolvedValueOnce(2);
  editVoice(store, { voiceChoice: "follow" });
  expect(await store.flushSettingsRevision()).toBe(2);
  expect(patchState).toHaveBeenLastCalledWith(4, { tts: { ...remote.state.settings.tts, voiceChoice: "follow" } });
  vi.mocked(patchState).mockResolvedValueOnce(1);
  store.updateGeneral({ microphoneEnabled: false });
  expect(await store.flushSettingsRevision()).toBe(1);
  expect(patchState).toHaveBeenCalledTimes(3);
});

it("ignores a late standalone read after another read changed the known digest", async () => {
  const store = await webEditor(snapshot(100));
  let finish!: (value: StateSnapshot) => void;
  vi.mocked(fetchState).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(snapshot(4, { lang: "ja" }));
  const late = store.refreshSettings();
  expect(await store.refreshSettings()).toBe(true);
  finish(snapshot(500, { lang: "en" }));
  expect(await late).toBe(false);
  expect(await store.flushSettingsRevision()).toBe(4);
  expect(store.getSettings().general.lang).toBe("ja");
});

it("keeps a smaller standalone digest observed after a write but before its receipt", async () => {
  const store = await webEditor(snapshot(100));
  let finish!: (version: number) => void;
  vi.mocked(patchState).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  editVoice(store, { voiceChoice: "manual" });
  const saving = store.flushSettingsRevision();
  await vi.advanceTimersByTimeAsync(0);
  const newer = snapshot(4);
  newer.state.settings.tts.voiceChoice = "remote";
  vi.mocked(fetchState).mockResolvedValueOnce(newer);
  expect(await store.refreshSettings()).toBe(true);
  finish(200);
  expect(await saving).toBe(4);
  expect(store.getSettings().tts.voiceChoice).toBe("remote");
});
