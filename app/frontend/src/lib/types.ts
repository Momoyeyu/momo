import type { PortraitId } from "../../../contracts/portraits";

// 全局共享类型——各模块契约的单一来源。

/** OpenAI 兼容 LLM 端点（url 可为 base 或完整 /chat/completions 地址）。 */
export interface LlmConfig {
  url: string;
  key: string;
  model: string;
  thinking: boolean;
  vision?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export interface ImageRef {id:string;mime:string;width:number;height:number;animated?:boolean;unavailable?:boolean}

/** 服务协议可选，旧配置默认使用 GPT-SoVITS。 */
export interface TtsConfig {
  engine?: "gpt-sovits" | "index-tts";
  /** GPT-SoVITS api_v2 的服务地址（如 http://127.0.0.1:9880）。 */
  url: string;
  key: string;
  indexUrl?: string;
  indexKey?: string;
  /** follow, custom, or the stable ID of a bundled voice. */
  voiceChoice?: string;
  /** Player import, retained while a different voice is selected. */
  voice: string;
  /** Binds a saved import to its content, including replacements under the same name. */
  referenceVersion?: string;
  /** 参考音频对应的文本；留空则 ref_free 合成（相似度略降）。 */
  prompt: string;
  // 语言不在这里：TTS 合成语言跟随**对话语言**（settings.general.chatLang），
  // 由调用方按请求传入（见 services/ttsClient.ts 的 SpeakOptions.lang）。
}

/** 界面语言（i18n）；新增语言同时在 i18n/ 注册字典。 */
// 与后端契约同形的类型由 OpenAPI 生成（api/types.ts），这里只转出 ——
// 页面继续从 lib/types 取类型，不必关心它们从哪来。
export type { Memory } from "../api/types";
/** Durable transcript identity, independent of the prompt's bounded context window. */
export type StoredMessage = import("../api/types").StoredMessage & {
  eventId?: string;
  runId?: string;
  source?: string;
  accountId?: string;
  peerId?: string;
  senderId?: string;
  speakerName?: string;
  conversationName?: string;
  externalMessageId?: string | null;
  seq?: number;
  voices?:string[]; images?: ImageRef[];
};

export type Lang = "zh" | "ja" | "en";

/** 通用设置（语言等，与具体服务无关）。 */
export interface GeneralConfig {
  /** 界面语言（产品 UI）。 */
  lang: Lang;
  /** momo 对话语言；"auto" = 跟随界面语言。 */
  chatLang: Lang | "auto";
  /** 对话框背景不透明度 0–100（%）。 */
  dialogOpacity: number;
  /** 文字速度 0–100：句内逐字上屏速率上限（100 = 贴着 LLM 生成速度）。 */
  textSpeed: number;
  /** 切句速度 0–100：句间停顿与无 TTS 驻留的统一缩放。 */
  sentenceSpeed: number;
  /** TTS 语音播放音量 0–100（%）。 */
  voiceVolume: number;
  sfxVolume?: number;
  musicVolume?: number;
  sfxMuted?: boolean;
  musicMuted?: boolean;
  soundPalette?: "warm"|"glass";
  /** chat 页左上角是否显示对话状态条（空闲/聆听/思考/回应）。 */
  showStatus: boolean;
  /** 使用内置识别的语音输入开关。 */
  voiceInput: boolean;
  asrCorrection?: boolean;
  /** 用户选择，独立于临时运行/挂起状态。 */
  voiceMuted?: boolean;
  microphoneEnabled?: boolean;
  chatCloseUp?: boolean;
  petCloseUp?: boolean;
  petDialogCollapsed?: boolean;
  petClickThrough?: boolean;
  nativeInteract?: boolean;
  browserInteract?: boolean;
  minecraftChat?: boolean;
  minecraftPlay?: boolean;
  minecraftMove?: boolean;
  /** Empty means follow the local system time zone. */
  phoneTimeZone?: string;
  phonePresentation?: "auto" | "open" | "closed";
}

/** MCP 拓展登记项：外部 MCP server 的连接配置（backend 每回合按此连接并
 *  导入 tools/list，工具以 {server}_{tool} 注入）。
 *  通用字段 {name, transport, enabled}；stdio 分支 {command, args, env}，
 *  http 分支 {endpoint, headers}——两分支字段并存，按 transport 取用。 */
export type McpPermission = "mcp.tools" | "channels.send" | "activities.game" | "activities.computer";
export interface McpExtension {
  /** 显示名；同时用作工具名前缀（backend 会合法化为 [a-zA-Z0-9_]）。 */
  name: string;
  /** 连接方式：stdio = 本地命令子进程；http = Streamable HTTP 端点。 */
  transport: "stdio" | "http" | "sse";
  /** 开关；关闭即不连接不注入（下一回合生效）。 */
  enabled: boolean;
  /** Local MCP servers resolve relative scripts and resources from this directory. */
  cwd?: string;
  /** stdio：可执行名（如 `npx`、`uvx`）。 */
  command: string;
  /** stdio：参数数组，按序传给子进程（如 ["-y","tavily-mcp"]）。 */
  args: string[];
  /** stdio：环境变量键值对——密钥类凭据走这里（如 TAVILY_API_KEY）。 */
  env: Record<string, string>;
  /** http：MCP 端点 URL（http(s)://…）。 */
  endpoint: string;
  /** http：请求头键值对——鉴权统一走这里（Authorization: Bearer …）。 */
  headers: Record<string, string>;
  /** Reviewed adapters declare actual scopes; preserve these across configuration edits. */
  declaredPermissions?: McpPermission[];
  /** Explicitly granted scopes are separate from the adapter's declaration. */
  grantedPermissions?: McpPermission[];
}

export interface Settings {
  general: GeneralConfig;
  llm: LlmConfig;
  tts: TtsConfig;
  /** 已登记的 MCP 拓展清单。 */
  extensions: McpExtension[];
}

export interface ChatMessage {
  id: string;
  displayParts?: StoredMessage["displayParts"];
  eventId?: string;
  runId?: string;
  source?: string;
  accountId?: string;
  peerId?: string;
  senderId?: string;
  speakerName?: string;
  conversationName?: string;
  externalMessageId?: string | null;
  seq?: number;
  voices?:string[]; images?: ImageRef[];
  role: "user" | "assistant";
  text: string;
  at: string;
}

export type ChatStatus = "idle" | "listening" | "thinking" | "speaking";

/** 设置服务投影，编辑时只提交发生变化的字段。
 *  初始记忆（pin）与会话历史在 momo.db，不在此 schema。 */
export interface PersistedState {
  settings: Settings;
  avatarId: PortraitId;
}

export const CHAT_SETTING_KEYS = [
  "lang", "chatLang", "voiceVolume", "musicVolume", "sfxVolume", "voiceMuted", "musicMuted", "sfxMuted",
] as const;

export type SettingsReceipt = {
  t: "settings_changed";
  patch: {
    general?: Partial<Pick<GeneralConfig, typeof CHAT_SETTING_KEYS[number]>>;
    avatarId?: PortraitId;
  };
  extensionsChanged?: boolean;
};
