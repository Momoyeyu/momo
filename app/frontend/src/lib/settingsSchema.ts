import type { AvatarMeta, McpExtension, PersistedState, Settings } from "./types";
import { mergeBuiltinResources } from "../live2d/controlCatalog";
import { mcpPermissions } from "./mcpPermissions";
import { DEFAULT_AVATAR, PORTRAITS, isPortrait, portraitMeta, installedPortrait } from "../portraits/cast";

/** Older profiles and imported backups refer to Hiyori by this stable ID. */
export const AVATAR_BUILTIN = "builtin";

function hiyori(): AvatarMeta {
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

export const DEFAULT_SETTINGS: Settings = {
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

export function defaults(): PersistedState {
  return {
    settings: structuredClone(DEFAULT_SETTINGS),
    avatars: normalizeAvatars([]),
    avatarId: DEFAULT_AVATAR,
  };
}

const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** Built-in appearance metadata belongs to the application. Edits belong to the player. */
function normalizeAvatars(raw: unknown): AvatarMeta[] {
  const list = (Array.isArray(raw) ? raw : []).filter(
    (a): a is AvatarMeta =>
      !!a && typeof a === "object" && typeof (a as AvatarMeta).id === "string",
  );
  const live = list.find(a => a.id === AVATAR_BUILTIN);
  return [
    ...PORTRAITS.map(id => portraitMeta(id, list.find(a => a.id === id)?.resources)),
    live ? { ...live, builtin: true, resources: mergeBuiltinResources(live.resources) } : hiyori(),
    ...list.filter(a => !isPortrait(a.id) && a.id !== AVATAR_BUILTIN),
  ];
}

/** Only the old service's untouched placeholder meant “use the product default”.
 * Registration of either edition makes even an unedited Hiyori an explicit choice. */
function isFactoryAvatar({ avatars, avatarId }: Partial<PersistedState>) {
  if (avatarId !== AVATAR_BUILTIN || avatars?.length !== 1) return false;
  const entry = avatars[0];
  return entry?.id === AVATAR_BUILTIN && entry.builtin === true && entry.name === "Hiyori"
    && entry.manifest === "Hiyori.model3.json" && entry.fileName === "" && entry.size === 0
    && entry.addedAt === "" && entry.resources?.expressions?.length === 0 && entry.resources.motions?.length === 0;
}

/** Register only missing built-ins, preserving opaque fields in existing entries.
 * The settings tools need an installed ID and a name, not another copy of the script. */
export function avatarRegistration(raw: Partial<PersistedState>): Partial<Pick<PersistedState, "avatars" | "avatarId">> {
  const list = Array.isArray(raw.avatars) ? raw.avatars : [];
  const missing = PORTRAITS.filter(id => !list.some(a => a?.id === id));
  if (!missing.length) return {};
  const entries = missing.map(installedPortrait);
  return {
    avatars: [...entries, ...list],
    ...(!raw.avatarId || isFactoryAvatar(raw) ? { avatarId: DEFAULT_AVATAR } : {}),
  };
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

export function normalize(parsed: Partial<PersistedState>): PersistedState {
  const d = DEFAULT_SETTINGS;
  const s = parsed.settings;
  const avatars = normalizeAvatars(parsed.avatars);
  return {
    settings: {
      general: { ...d.general, ...s?.general },
      llm: { ...d.llm, ...s?.llm, thinking: s?.llm?.thinking === true },
      tts: { ...d.tts, ...s?.tts },
      extensions: normalizeExtensions(s?.extensions),
    },
    avatars,
    avatarId:
      parsed.avatarId && !isFactoryAvatar(parsed) && avatars.some((a) => a.id === parsed.avatarId)
        ? parsed.avatarId
        : DEFAULT_AVATAR,
  };
}
