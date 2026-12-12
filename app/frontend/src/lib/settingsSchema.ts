import type { AvatarMeta, McpExtension, PersistedState, Settings } from "./types";
import { mergeBuiltinResources } from "../live2d/controlCatalog";
import { mcpPermissions } from "./mcpPermissions";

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
    avatars: [builtinAvatar()],
    avatarId: AVATAR_BUILTIN,
  };
}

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

export function normalize(parsed: Partial<PersistedState>): PersistedState {
  const d = defaults();
  const s = parsed.settings;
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
