// localStorage 持久化 + useSyncExternalStore 订阅。
// 所有跨页面共享状态（设置/形象清单）的唯一入口。
// 普通记忆与对话历史归 backend 管，不进本 store。

import type {
  AvatarMeta,
  McpExtension,
  PersistedState,
  Settings,
  SettingsReceipt,
} from "./types";
import { CHAT_SETTING_KEYS } from "./types";
import { mergeBuiltinResources } from "../live2d/controlCatalog";
import { fetchState, putState } from "../services/stateClient";
import {mcpPermissions} from './mcpPermissions';

export type { PersistedState };

const STORAGE_KEY = "momo-web.v1";

/** 内置模型（Hiyori）的 avatarId 取值。 */
export const AVATAR_BUILTIN = "builtin";

/** 内置形象条目：始终位于 avatars[0]，不可删除。 */
function builtinAvatar(): AvatarMeta {
  return {
    id: AVATAR_BUILTIN,
    builtin: true,
    name: "Hiyori",
    fileName: "",
    manifest: "Hiyori.model3.json",
    size: 0,
    addedAt: "",
    resources: mergeBuiltinResources(),
  };
}

const DEFAULT_SETTINGS: Settings = {
  general: {
    lang: "zh",
    chatLang: "auto",
    dialogOpacity: 66,
    textSpeed: 60,
    sentenceSpeed: 60,
    voiceVolume: 100,
    sfxVolume: 35,
    musicVolume: 22,
    sfxMuted: false,
    musicMuted: false,
    soundPalette: "warm",
    showStatus: true,
    voiceInput: true,
    voiceMuted: false,
    microphoneEnabled: false,
    chatCloseUp: true,
    petCloseUp: false,
    petDialogCollapsed: true,
    petClickThrough: false,
    nativeInteract: false,
    browserInteract: false,
    minecraftChat: false,
    minecraftMove: false,
    phonePresentation: "auto",
    phoneTimeZone: "",
  },
  // 服务地址与模型一律留空：新用户按输入框里的灰色提示自己填。
  // 这里曾经预填过 deepseek / 本机端口 / 某台内网 embedding 服务器的地址 ——
  // 那些是开发者的环境，不该随仓库发给每个 clone 的人。
  llm: { url: "", key: "", model: "", thinking: false },
  tts: { engine: "gpt-sovits", url: "", key: "", voice: "", prompt: "" },
  extensions: [],
};

/** 说话人显示名（铭牌、backlog 用）。人设本体在 backend/resources/soul.md，
 *  前端只需要一个显示名 —— 改人设名时两处一起改。 */
export const SPEAKER_NAME = "momo";

function defaults(): PersistedState {
  return {
    settings: structuredClone(DEFAULT_SETTINGS),
    avatars: [builtinAvatar()],
    avatarId: AVATAR_BUILTIN,
  };
}

/** 存储后端抽象：浏览器 localStorage / 无窗口环境内存实现。 */
interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function defaultBackend(): StorageLike {
  if (typeof globalThis.localStorage !== "undefined") return globalThis.localStorage;
  return createMemoryStorage();
}

let backend: StorageLike = defaultBackend();

// A synchronous journal protects switch/level choices if the app quits during
// the 300 ms debounce or while the backend is unavailable. Only unacknowledged
// general fields are replayed; credentials and imported state are never copied.
const GENERAL_PENDING_KEY = 'momo-general.pending.v1';
function readPendingGeneral(): Partial<Settings['general']> {
  try {
    const raw=JSON.parse(backend.getItem(GENERAL_PENDING_KEY)||'{}');
    return Object.fromEntries(Object.entries(raw).filter(([key,value])=>
      key in DEFAULT_SETTINGS.general && typeof value===typeof DEFAULT_SETTINGS.general[key as keyof Settings['general']]
    ));
  } catch {return {};}
}
let pendingGeneral=readPendingGeneral();
function storePendingGeneral(){
  try{backend.setItem(GENERAL_PENDING_KEY,JSON.stringify(pendingGeneral));}catch{/* In-memory preferences still work. */}
}
async function saveSnapshot(snapshot: Record<string,unknown>): Promise<boolean>{
  if (refreshBeforeSave) {
    if (!await refreshBeforeSave()) return false;
    refreshBeforeSave = null;
    snapshot = { ...passthrough, ...state };
  }
  const ok=await putState(snapshot);
  if(ok){
    const general=(snapshot as unknown as PersistedState).settings.general;
    for(const key of Object.keys(pendingGeneral) as (keyof Settings['general'])[]){
      if(pendingGeneral[key]===general[key])delete pendingGeneral[key];
    }
    storePendingGeneral();
  }
  return ok;
}

/**
 * schema 外顶层字段（将来新增字段）：读取时记下、PUT 时原样带上——
 * PUT 是整体替换，不透传会把它们抹掉。
 */
let passthrough: Record<string, unknown> = {};
const KNOWN_KEYS = new Set(["settings", "avatars", "avatarId"]);

const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** avatars 归一化：保证内置条目在首位；内置条目缺 resources 时补出厂清单
 * （导入条目缺省保留 undefined——设置页再按需懒解析 zip 补回）。 */
function normalizeAvatars(raw: unknown): AvatarMeta[] {
  const list = (Array.isArray(raw) ? raw : []).filter(
    (a): a is AvatarMeta =>
      !!a && typeof a === "object" && typeof (a as AvatarMeta).id === "string",
  );
  const norm = list.map((a) =>
    a.id === AVATAR_BUILTIN
      ? {
          ...a,
          builtin: true as const,
          resources: mergeBuiltinResources(a.resources),
        }
      : a,
  );
  if (!norm.some((a) => a.id === AVATAR_BUILTIN)) norm.unshift(builtinAvatar());
  return norm;
}

/** extensions 归一化：逐条补默认字段，非对象条目丢弃；enabled 缺省视为开。
 *  旧 apiKey 字段已废除——读到直接丢弃，不做迁移。 */
function normalizeExtensions(raw: unknown): McpExtension[] {
  const strDict = (v: unknown): Record<string, string> =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).filter(
            (e): e is [string, string] => typeof e[1] === "string",
          ),
        )
      : {};
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((o): McpExtension => ({
      name: typeof o.name === "string" ? o.name : "",
      transport: o.transport === "stdio" || o.transport === "sse" ? o.transport : "http",
      enabled: o.enabled !== false,
      command: typeof o.command === "string" ? o.command : "",
      args: strArr(o.args),
      env: strDict(o.env),
      endpoint: typeof o.endpoint === "string" ? o.endpoint : "",
      headers: strDict(o.headers),
      ...mcpPermissions(o),
    }));
}

function mergeExtensionChanges(baseline: McpExtension[], local: McpExtension[], remote: McpExtension[]): McpExtension[] {
  if (baseline === local) return remote;
  const byName = (entries: McpExtension[]) => {
    const groups = new Map<string, McpExtension[]>();
    for (const entry of entries) {
      const group = groups.get(entry.name);
      if (group) group.push(entry);
      else groups.set(entry.name, [entry]);
    }
    return groups;
  };
  const previous = byName(baseline);
  const edited = byName(local);
  const changed = new Map<string, McpExtension[]>();
  for (const [name] of previous) {
    if (!edited.has(name)) changed.set(name, []);
  }
  for (const [name, group] of edited) {
    if (JSON.stringify(previous.get(name)) !== JSON.stringify(group)) changed.set(name, group);
  }
  // Preserve unedited entries in remote order, including legacy duplicate names.
  const merged: McpExtension[] = [];
  const used = new Set<string>();
  for (const entry of remote) {
    const group = changed.get(entry.name);
    if (!group) merged.push(entry);
    else if (!used.has(entry.name)) {
      merged.push(...group);
      used.add(entry.name);
    }
  }
  for (const [name, group] of changed) {
    if (!used.has(name)) merged.push(...group);
  }
  return merged;
}

/** 记下 schema 外顶层字段，PUT 时原样带回。 */
function capturePassthrough(raw: Record<string, unknown>): void {
  for (const k of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(k)) passthrough[k] = raw[k];
  }
}

let state: PersistedState = load();
const listeners = new Set<() => void>();

function merge(parsed: Partial<PersistedState>): PersistedState {
  const d = defaults();
  const s = parsed.settings;
  capturePassthrough(parsed as Record<string, unknown>);
  const avatars = normalizeAvatars(parsed.avatars ?? d.avatars);
  return {
    settings: {
      general: { ...d.settings.general, ...s?.general },
      llm: { ...d.settings.llm, ...s?.llm, thinking: s?.llm?.thinking === true },
      tts: { ...d.settings.tts, ...s?.tts },
      extensions: normalizeExtensions(s?.extensions),
    },
    avatars,
    avatarId:
      parsed.avatarId && avatars.some((a) => a.id === parsed.avatarId)
        ? parsed.avatarId
        : AVATAR_BUILTIN,
  };
}

function load(): PersistedState {
  try {
    const raw = backend.getItem(STORAGE_KEY);
    if (!raw) return defaults();
    return merge(JSON.parse(raw) as Partial<PersistedState>);
  } catch {
    return defaults();
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saveInFlight: Promise<boolean> = Promise.resolve(true);
let persistencePaused = 0;
let saveQueued = false;
let settingsTurnDone: Promise<void> | null = null;
let refreshBeforeSave: (() => Promise<boolean>) | null = null;

const inBrowser = (): boolean =>
  typeof window !== "undefined" && typeof fetch === "function";

/**
 * 启动时从 backend 恢复配置（backend 权威，localStorage 仅离线缓存）。
 * backend 无数据或不可达时静默维持 localStorage 态。
 */
export async function bootPersist(): Promise<void> {
  if (!inBrowser()) return;
  const remote = await fetchState();
  if (!remote) return;
  state = merge(remote);
  state.settings.general={...state.settings.general,...pendingGeneral};
  persist();
  for(const listener of listeners)listener();
}

/** 防抖 PUT /api/state；失败静默（localStorage 仍兜底）。 */
function remoteSave(): void {
  if (!inBrowser()) return;
  if (persistencePaused || settingsTurnDone) { saveQueued = true; return; }
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(writePendingState, 300);
}

function writePendingState(): void {
  if (saveTimer === null) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  const snapshot = { ...passthrough, ...state };
  saveInFlight = saveInFlight.then(() => saveSnapshot(snapshot));
}

export async function flushPendingState(): Promise<void> {
  writePendingState();
  if (!await saveInFlight) throw new Error("Could not save configuration");
}

/** Keep full-document saves ordered around committed changes from a local Chat turn. */
export async function beginChatSettings() {
  while (settingsTurnDone) await settingsTurnDone;
  writePendingState();
  let finish!: () => void;
  settingsTurnDone = new Promise<void>(resolve => { finish = resolve; });
  const close = (): void => {
    settingsTurnDone = null;
    finish();
    resumeQueuedSave();
  };
  let settledAvatar = state.avatarId;
  let settledExtensions = state.settings.extensions;
  try {
    if (!await saveInFlight) {
      settledAvatar = state.avatarId;
      settledExtensions = state.settings.extensions;
      saveInFlight = saveSnapshot({ ...passthrough, ...state });
      if (!await saveInFlight) throw new Error("Could not save configuration");
    }
    if (refreshBeforeSave && await refreshBeforeSave()) {
      refreshBeforeSave = null;
      settledAvatar = state.avatarId;
      settledExtensions = state.settings.extensions;
    }
  } catch (error) {
    close();
    throw error;
  }

  function applyPatch(patch: SettingsReceipt["patch"]): void {
    const general = { ...patch.general, ...pendingGeneral };
    const avatarId = patch.avatarId;
    const applyAvatar = avatarId !== undefined && state.avatarId === settledAvatar
      && state.avatars.some(avatar => avatar.id === avatarId);
    if (Object.keys(general).length || applyAvatar) {
      state = {
        ...state,
        settings: { ...state.settings, general: { ...state.settings.general, ...general } },
        ...(applyAvatar ? { avatarId } : {}),
      };
      if (applyAvatar) settledAvatar = avatarId;
      cacheState();
      for (const listener of listeners) listener();
    }
  }

  function applyExtensions(extensions: McpExtension[]): void {
    const remote = normalizeExtensions(extensions);
    const merged = mergeExtensionChanges(settledExtensions, state.settings.extensions, remote);
    settledExtensions = remote;
    if (JSON.stringify(merged) === JSON.stringify(state.settings.extensions)) return;
    state = { ...state, settings: { ...state.settings, extensions: merged } };
    cacheState();
    for (const listener of listeners) listener();
  }

  async function refreshCommitted(): Promise<boolean> {
    const remote = await fetchState(AbortSignal.timeout(5000));
    if (!remote?.settings) return false;
    const current = remote.settings;
    const general = Object.fromEntries(CHAT_SETTING_KEYS.flatMap(key => {
      const value = current.general?.[key];
      return value === undefined || value === state.settings.general[key] ? [] : [[key, value]];
    }));
    applyPatch({ general, avatarId: remote.avatarId });
    if (Array.isArray(current.extensions)) applyExtensions(current.extensions);
    return true;
  }

  async function reconcile(): Promise<void> {
    if (inBrowser()) refreshBeforeSave = await refreshCommitted() ? null : refreshCommitted;
  }

  async function apply({ patch, extensionsChanged }: SettingsReceipt): Promise<void> {
    applyPatch(patch);
    if (extensionsChanged) await reconcile();
  }

  return { apply, reconcile, close };
}

function resumeQueuedSave(): void {
  if (!persistencePaused && !settingsTurnDone && saveQueued) {
    saveQueued = false;
    remoteSave();
  }
}

/** Hold debounced writes across a consistent backup or destructive restore.
 * Successful restore leaves the hold active until document reload; otherwise
 * an old local calibration update could overwrite the imported configuration.
 */
export async function pausePersistence(): Promise<() => void> {
  while (settingsTurnDone) await settingsTurnDone;
  persistencePaused++;
  if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null; }
  saveQueued = false;
  const resume = (): void => {
    persistencePaused--;
    resumeQueuedSave();
  };
  try {
    await saveInFlight;
    if (inBrowser() && !await saveSnapshot({ ...passthrough, ...state }))
      throw new Error('Could not save configuration');
    return resume;
  } catch (error) { resume(); throw error; }
}

function cacheState(): void {
  try {
    backend.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 存储满/隐私模式：内存态仍然生效
  }
}

function persist(): void {
  cacheState();
  remoteSave();
}

export function getState(): PersistedState {
  return state;
}

/**
 * 外部改动 backend state 后（如读档）重拉 passthrough。
 * 先掐掉在途防抖写：它携带的仍是改动前的 passthrough。
 */
export async function resyncPassthrough(): Promise<void> {
  if (!inBrowser()) return;
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const remote = await fetchState();
  if (!remote) return;
  passthrough = {};
  capturePassthrough(remote as Record<string, unknown>);
}

export function getSettings(): Settings {
  return state.settings;
}

/** 铭牌/说话人显示名：人设卡名留空时退回默认。 */
export function speakerName(): string {
  return SPEAKER_NAME;
}

export function getAvatars(): AvatarMeta[] {
  return state.avatars;
}

export function getAvatarId(): string {
  return state.avatarId;
}

/** 局部更新 + 持久化 + 通知订阅者。 */
export function update(patch: Partial<PersistedState>): void {
  if(patch.settings&&!persistencePaused&&inBrowser()){
    for(const key of Object.keys(DEFAULT_SETTINGS.general) as (keyof Settings['general'])[]){
      const value=patch.settings.general[key];
      if(value!==undefined&&value!==state.settings.general[key])Object.assign(pendingGeneral,{[key]:value});
    }
    storePendingGeneral();
  }
  state = { ...state, ...patch };
  persist();
  for (const l of listeners) l();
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
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}

/** Shared preference writes always merge the latest state, not a stale render snapshot. */
export function updateGeneral(patch: Partial<Settings["general"]>): void {
  update({settings:{...state.settings,general:{...state.settings.general,...patch}}});
}
