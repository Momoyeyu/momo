/** Renderer projection of committed settings plus the player's uncommitted edits. */
import type { GeneralConfig, LlmConfig, PersistedState, Settings, SettingsReceipt, TtsConfig } from "./types";
import { defaults, DEFAULT_SETTINGS, normalize, SPEAKER_NAME } from "./settingsSchema";
import { isPortrait, type PortraitId } from "../../../contracts/portraits";
import { changesSince, rebase } from "./settingsDraft";
import { voiceChoice } from "./voices";
import { fetchState, patchState, putState, type StateSnapshot } from "../services/stateClient";

export { SPEAKER_NAME } from "./settingsSchema";
export type { PersistedState };

const STORAGE_KEY = "momo-web.v1";
const GENERAL_PENDING_KEY = "momo-general.pending.v1";
const inBrowser = () => typeof window !== "undefined" && typeof fetch === "function";

function cached<T>(key: string): T | undefined {
  try { return JSON.parse(localStorage.getItem(key) ?? "null") ?? undefined; }
  catch { return undefined; }
}

function cache(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { /* Runtime state still works in privacy mode. */ }
}

function readPending(): Partial<GeneralConfig> {
  const general = DEFAULT_SETTINGS.general;
  return Object.fromEntries(Object.entries(cached<object>(GENERAL_PENDING_KEY) ?? {}).filter(([key, value]) =>
    Object.hasOwn(general, key) && typeof value === typeof general[key as keyof GeneralConfig]));
}

const pending = readPending();
let legacyCache = false;
let cachedLanguage: GeneralConfig["lang"] | undefined;
function startupState(): PersistedState {
  const raw = cached<Partial<PersistedState>>(STORAGE_KEY);
  legacyCache = !!raw?.settings?.llm;
  cachedLanguage = raw?.settings?.general?.lang;
  return normalize(raw ?? {});
}

let state = startupState();

/** The loading screen and a first meeting without settings share one locale. */
export function startupLanguage(locale: string): GeneralConfig["lang"] {
  if (cachedLanguage === "zh" || cachedLanguage === "en" || cachedLanguage === "ja") {
    return cachedLanguage;
  }
  const language = locale.toLowerCase().split(/[-_]/)[0];
  return language === "en" || language === "ja" ? language : "zh";
}
let profileRead = false;
let importingLegacy = false;
let committed = state;
let revision: number | null = null;
let latestEvent = -1;
// Desktop emits a monotonic cursor. Standalone HTTP uses an opaque digest
// of the YAML contents, so only equality is meaningful there.
const orderedRevisions = () => typeof window !== "undefined" && typeof window.momoDesktop?.onSettingsChanged === "function";
const newerEvent = () => orderedRevisions() && revision !== null && latestEvent > revision;
function superseded(submitted: number, received: number) {
  return orderedRevisions() ? revision !== null && received < revision
    : revision !== submitted && revision !== received;
}
let unsubscribe: (() => void) | undefined;
let refreshing = false;
let needsRefresh = false;
let passthrough: Record<string, unknown> = {};
const listeners = new Set<() => void>();

let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saveInFlight: Promise<boolean> = Promise.resolve(true);
let saveFailed = false;
// An undo during a pending write can equal the old baseline. Keep just the
// edited field names in memory, never another copy of service credentials.
const pendingVoice = new Set<keyof TtsConfig>();
let persistencePaused = 0;
let saveQueued = false;
let settingsTurnDone: Promise<void> | null = null;

function cacheLocale(lang: GeneralConfig["lang"]) {
  if (legacyCache && !profileRead && inBrowser()) return;
  cache(STORAGE_KEY, { settings: { general: { lang } } });
  legacyCache = false;
}

function publish(next: PersistedState) {
  if (next === state) return;
  const lang = next.settings.general.lang;
  if (!importingLegacy && (state.settings.general.lang !== lang || legacyCache)) cacheLocale(lang);
  state = next;
  for (const listener of listeners) listener();
}

function project(next: PersistedState) {
  const merged = rebase(committed, state, next, pending, pendingVoice);
  const previous = state.settings.tts;
  const current = merged.settings.tts;
  if (previous.voice !== current.voice || previous.referenceVersion !== current.referenceVersion) {
    pendingVoice.delete("prompt");
  }
  committed = next;
  publish(merged);
}

/** Older standalone servers replace the whole document. Preserve opaque sections
 * without writing a retired character catalog back into the profile. */
function extraFields(raw: Partial<PersistedState>): Record<string, unknown> {
  const fields: Record<string, unknown> = { ...raw };
  delete fields.settings;
  delete fields.avatarId;
  delete fields.avatars;
  return fields;
}

function accept(snapshot: StateSnapshot, writing = false) {
  // The first successful read may be a retry after startup. Keep the old
  // document intact until its migration is confirmed or the core has a profile.
  const initial = !profileRead;
  if (initial) {
    profileRead = true;
    importingLegacy = !snapshot.state.settings && legacyCache;
    if (importingLegacy) committed = defaults();
  }
  revision = snapshot.revision;
  if (revision === null) passthrough = extraFields(snapshot.state);
  const profile = normalize(snapshot.state);
  // An empty read has no preferred language. Keep the loading locale as the
  // baseline, so opening the permission prompt doesn't create a profile edit.
  // A pending choice must still be diffed against the real storage defaults.
  if (!snapshot.state.settings && !importingLegacy && !pending.lang) {
    profile.settings.general.lang = startupLanguage(navigator.language);
  }
  project(profile);
  needsRefresh = false;
  if (initial) {
    if (!importingLegacy) cacheLocale(state.settings.general.lang);
    if (!writing && (importingLegacy || Object.keys(pending).length)) remoteSave();
  }
}

async function refresh(signal?: AbortSignal, writing = false): Promise<boolean> {
  const baseline = committed;
  const snapshot = await fetchState(signal ?? AbortSignal.timeout(5000));
  // A guide read or turn reconciliation can finish after a newer edit.
  if (signal?.aborted) return false;
  if (orderedRevisions()) {
    if (revision !== null && snapshot?.revision != null && snapshot.revision < revision) return false;
  } else if (baseline !== committed) return false;
  if (!snapshot || (revision !== null && snapshot.revision === null)) {
    needsRefresh = true;
    return false;
  }
  accept(snapshot, writing);
  return true;
}

// A lost setup receipt can leave the renderer behind the committed profile.
export { refresh as refreshSettings };

/** A local acknowledgment only clears the values that were actually submitted. */
function acknowledge(snapshot: PersistedState) {
  committed = snapshot;
  for (const key of pendingVoice) {
    if (state.settings.tts[key] === snapshot.settings.tts[key]) pendingVoice.delete(key);
  }
  if (importingLegacy) {
    importingLegacy = false;
    cacheLocale(state.settings.general.lang);
  }
  for (const key of Object.keys(pending) as (keyof GeneralConfig)[]) {
    if (pending[key] === snapshot.settings.general[key]) delete pending[key];
  }
  cache(GENERAL_PENDING_KEY, pending);
}

async function saveSnapshot(): Promise<boolean> {
  const saved = await writeSnapshot();
  saveFailed = !saved;
  return saved;
}

async function writeSnapshot(): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (needsRefresh && !await refresh(undefined, true)) return false;
    const snapshot = state;
    if (revision === null) {
      if (!await putState({ ...passthrough, ...snapshot })) return false;
    } else {
      const patch = changesSince(committed, snapshot);
      if (Object.keys(patch).length) {
        const submitted = revision;
        const result = await patchState(submitted, patch);
        if (result === null || (orderedRevisions() && typeof result === "number" && result < submitted)) {
          // An interrupted response may have followed a durable write.
          needsRefresh = true;
          return false;
        }
        if (result === "conflict") {
          needsRefresh = true;
          continue;
        }
        if (superseded(submitted, result)) {
          // A concurrent read already saw a later commit. Drop only the
          // edits this response confirms and retain the newer projection.
          const latest = committed;
          acknowledge(snapshot);
          project(latest);
          return true;
        }
        revision = result;
      }
    }
    acknowledge(snapshot);
    return true;
  }
  return false;
}

// The player can quit before autosave or the current turn finishes. Persist
// this one field now, even if the WebView cannot journal the choice locally.
// Leave all drafts and whole-document writes on the normal save path.
async function saveMicOff(saved: boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (needsRefresh && !await refresh()) break;
    if (revision === null || persistencePaused || pending.microphoneEnabled !== false) break;
    const submitted = revision;
    const result = await patchState(submitted, { general: { microphoneEnabled: false } });
    if (result === "conflict") {
      needsRefresh = true;
      continue;
    }
    if (result === null) {
      needsRefresh = true;
      break;
    }
    if (superseded(submitted, result)) continue;
    revision = result;
    const { settings } = committed;
    committed = {
      ...committed,
      settings: { ...settings, general: { ...settings.general, microphoneEnabled: false } },
    };
    if (pending.microphoneEnabled === false) {
      delete pending.microphoneEnabled;
      cache(GENERAL_PENDING_KEY, pending);
    }
    break;
  }
  return saved;
}

function held() {
  return persistencePaused > 0 || settingsTurnDone !== null;
}

/** Collapse duplicate notifications, including the one from our own PATCH.
 * A chat turn consumes its own receipts before the stage observes a new avatar. */
function refreshEvents() {
  if (refreshing || held() || !newerEvent()) return;
  refreshing = true;
  saveInFlight = saveInFlight.then(async saved => {
    try {
      while (!held() && newerEvent()) {
        const before = revision;
        if (!await refresh() || revision === before) break;
      }
      return saved;
    } finally {
      refreshing = false;
    }
  });
}

export async function bootPersist(): Promise<void> {
  if (!inBrowser()) return;
  unsubscribe ??= window.momoDesktop?.onSettingsChanged?.(({ revision: cursor }) => {
    if (!Number.isSafeInteger(cursor) || cursor <= latestEvent) return;
    latestEvent = cursor;
    refreshEvents();
  });
  const snapshot = await fetchState();
  if (!snapshot) {
    // Do not overwrite a profile we have never read.
    needsRefresh = true;
    return;
  }
  accept(snapshot);
  if (importingLegacy) {
    writePendingState();
    await saveInFlight;
  } else if (revision === null) remoteSave();
  refreshEvents();
}

if (import.meta.hot) import.meta.hot.dispose(() => { unsubscribe?.(); });

function remoteSave() {
  if (!inBrowser()) return;
  if (held()) {
    saveQueued = true;
    return;
  }
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writePendingState, 300);
}

function writePendingState() {
  if (saveTimer === undefined) return;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  saveInFlight = saveInFlight.then(saveSnapshot);
}

async function flushSettings(scope: "all" | "speech"): Promise<number | null> {
  // A new explicit attempt may recover a lost receipt. Never blind-retry
  // inside the failed flush. The next PATCH reads the remote baseline first.
  if (saveFailed && !held() && saveTimer === undefined) {
    saveInFlight = saveInFlight.then(saved => saved || saveSnapshot());
  }
  let checkedRevision: number | null | undefined;
  for (;;) {
    writePendingState();
    const tail = saveInFlight;
    const saved = await tail;
    // A user edit or a settings notification may have arrived during the write.
    if (tail !== saveInFlight || saveTimer !== undefined) continue;
    if (!saved || persistencePaused) throw new Error("Could not save configuration");
    if (needsRefresh || newerEvent()) {
      // Another notification can overtake the read. Continue only as long
      // as the observed revision advances, never spin on an unavailable one.
      if (checkedRevision === revision) throw new Error("Could not save configuration");
      checkedRevision = revision;
      // Pi receipts carry no revision. Read it without posting the drafts a
      // chat turn is keeping private, and serialize the read with other saves.
      saveInFlight = tail.then(async ok => { await refresh(); return ok; });
      continue;
    }
    const draft = changesSince(committed, state);
    const voiceDraft = draft.tts || (draft.avatarId && voiceChoice(state.settings.tts) === "follow");
    if (scope === "speech" ? voiceDraft : saveQueued || Object.keys(draft).length) {
      throw new Error("Could not save configuration");
    }
    return revision;
  }
}

export async function flushPendingState(): Promise<void> {
  await flushSettings("all");
}

/** Speech must use the committed voice and portrait. Legacy HTTP has no revision. */
export function flushSettingsRevision(): Promise<number | null> {
  return flushSettings("speech");
}

function resumeQueuedSave() {
  if (held()) return;
  refreshEvents();
  if (saveQueued) {
    saveQueued = false;
    remoteSave();
  }
}

/** Model receipts project already committed changes. No receipt writes back to storage. */
export async function beginChatSettings() {
  while (settingsTurnDone) await settingsTurnDone;
  writePendingState();
  let finish!: () => void;
  settingsTurnDone = new Promise<void>(resolve => { finish = resolve; });
  const close = () => {
    settingsTurnDone = null;
    finish();
    resumeQueuedSave();
  };
  try {
    if (!await saveInFlight) {
      saveInFlight = saveSnapshot();
      if (!await saveInFlight) throw new Error("Could not save configuration");
    }
    if (needsRefresh) await refresh();
  } catch (error) {
    close();
    throw error;
  }

  async function reconcile() {
    if (inBrowser()) await refresh();
  }

  async function apply({ patch, extensionsChanged }: SettingsReceipt) {
    const { settings } = committed;
    project({
      ...committed,
      settings: { ...settings, general: { ...settings.general, ...patch.general } },
      avatarId: isPortrait(patch.avatarId) ? patch.avatarId : committed.avatarId,
    });
    if (extensionsChanged) await reconcile();
    else if (revision !== null) needsRefresh = true;
  }

  return { apply, reconcile, close };
}

/** Complete the current edit before taking a backup or replacing a profile.
 * A successful restore stays paused until reload, discarding late writes. */
export async function pausePersistence(): Promise<() => void> {
  while (settingsTurnDone) await settingsTurnDone;
  persistencePaused++;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  saveQueued = false;
  const resume = () => {
    persistencePaused--;
    resumeQueuedSave();
  };
  try {
    if (inBrowser()) {
      saveInFlight = saveInFlight.then(saveSnapshot);
      if (!await saveInFlight) throw new Error("Could not save configuration");
    }
    return resume;
  } catch (error) {
    resume();
    throw error;
  }
}

/** Do not expose a connection to the first meeting until it has been saved. */
export async function saveModelConnection(llm: LlmConfig, signal: AbortSignal) {
  const resume = await pausePersistence();
  try {
    const latest = await fetchState(signal);
    if (!latest || signal.aborted) throw new Error("Could not read settings");
    const profile = normalize(latest.state);
    const next = { ...extraFields(latest.state), ...profile, settings: { ...profile.settings, llm } };
    if (latest.revision !== null) {
      const result = await patchState(latest.revision, { llm: { ...llm } }, signal);
      if (typeof result !== "number") throw new Error("Could not save model");
      accept({ revision: result, state: next });
    } else {
      if (!await putState({ ...state, ...next }, signal)) throw new Error("Could not save model");
      accept({ revision: null, state: next });
    }
  } finally {
    resume();
  }
}

export function getState(): PersistedState { return state; }
export function getSettings(): Settings { return state.settings; }
export function speakerName(): string { return SPEAKER_NAME; }
export function getAvatarId(): PortraitId { return state.avatarId; }

export function update(patch: Partial<PersistedState>): void {
  if ("avatars" in patch || ("avatarId" in patch && !isPortrait(patch.avatarId))) {
    throw new Error("Invalid character selection");
  }
  if (patch.settings && patch.settings.tts !== state.settings.tts && inBrowser()) {
    const before = state.settings.tts, after = patch.settings.tts;
    for (const key of Object.keys({ ...before, ...after }) as (keyof TtsConfig)[]) {
      if (before[key] !== after[key]) pendingVoice.add(key);
    }
  }
  if (patch.settings && !persistencePaused && inBrowser()) {
    let changed = false;
    for (const key of Object.keys(DEFAULT_SETTINGS.general) as (keyof GeneralConfig)[]) {
      const value = patch.settings.general[key];
      if (value !== undefined && value !== state.settings.general[key]) {
        Object.assign(pending, { [key]: value });
        changed = true;
      }
    }
    if (changed) cache(GENERAL_PENDING_KEY, pending);
  }
  publish({ ...state, ...patch });
  if (inBrowser()) remoteSave();
  else committed = state;
}

export function updateGeneral(patch: Partial<GeneralConfig>): void {
  const { settings } = state;
  update({ settings: { ...settings, general: { ...settings.general, ...patch } } });
  if (patch.microphoneEnabled !== false || !settings.general.microphoneEnabled) return;
  if (revision !== null && !persistencePaused) saveInFlight = saveInFlight.then(saveMicOff);
}

export function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function newId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID().replaceAll("-", "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return prefix + "_" + Date.now().toString(36) + "_" + rand;
}
