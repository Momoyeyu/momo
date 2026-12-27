import { afterEach, expect, it, vi } from "vitest";
import { defaults } from "./settingsSchema";
import { fetchState, patchState, putState, type StateSnapshot } from "../services/stateClient";
import type { McpExtension } from "./types";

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
