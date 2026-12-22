import type { McpExtension, PersistedState, Settings } from "./types";
import { DEFAULT_AVATAR, isPortrait } from "../../../contracts/portraits";
import { mcpPermissions } from "./mcpPermissions";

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
    asrCorrection: false,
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
    avatarId: DEFAULT_AVATAR,
  };
}

const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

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
  return {
    settings: {
      general: { ...d.general, ...s?.general, asrCorrection: s?.general?.asrCorrection === true },
      llm: { ...d.llm, ...s?.llm, thinking: s?.llm?.thinking === true },
      tts: { ...d.tts, ...s?.tts },
      extensions: normalizeExtensions(s?.extensions),
    },
    avatarId: isPortrait(parsed.avatarId) ? parsed.avatarId : DEFAULT_AVATAR,
  };
}
