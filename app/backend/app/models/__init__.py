"""后端的数据形状。

这些类型此前只存在于 docstring 和行尾注释里（`dict[str, Any]` 满天飞），
调用方必须读注释才知道键名。集中到这里后：

- 调用点自解释：`state["settings"]["llm"]["url"]` 无需注释；
- 归一化边界（`state.normalize_state`）之后的字段存在性由类型承诺，
  于是那层 `(state.get("settings") or {}).get(...) or {}` 的死防御可以删掉；
- `Literal` 别名取代魔法字符串（角色、SSE 事件名、transport）。

TypedDict 零运行时开销：这些形状本来就是 dict，构造点一行都不用改。
"""

from __future__ import annotations

from typing import Any, Literal
from typing_extensions import NotRequired, TypedDict

from ..contracts.music import MusicCommand
from ..contracts.portraits import Face, Gesture, PortraitId

# ==================== 配置层（桌面版 SQLite、独立 Web 版 YAML） ====================

Transport = Literal["stdio", "http", "sse"]


class LlmConfig(TypedDict):
    url: str
    key: str
    model: str
    thinking: bool
    vision: NotRequired[bool]
    contextWindow: NotRequired[int]
    maxOutputTokens: NotRequired[int]


class TtsConfig(TypedDict):
    """语音引擎配置。两种端点独立保存，共用当前声线。"""

    engine: NotRequired[Literal["gpt-sovits", "index-tts"]]
    url: str
    key: str
    indexUrl: NotRequired[str]
    indexKey: NotRequired[str]
    voiceChoice: NotRequired[str]  # follow, custom, or a shipped preset ID
    voice: str
    referenceVersion: NotRequired[str]
    prompt: str


class Extension(TypedDict):
    """一条 MCP server 记录；stdio 与 http 分支的字段并存。"""

    name: str
    transport: Transport
    enabled: bool
    command: str
    args: list[str]
    env: dict[str, str]
    endpoint: str
    headers: dict[str, str]


class GeneralSettings(TypedDict):
    lang: str
    chatLang: str
    dialogOpacity: int
    textSpeed: int
    sentenceSpeed: int
    voiceVolume: int
    sfxVolume: NotRequired[int]
    musicVolume: NotRequired[int]
    voiceMuted: NotRequired[bool]
    sfxMuted: NotRequired[bool]
    musicMuted: NotRequired[bool]
    soundPalette: NotRequired[Literal["warm", "glass"]]
    showStatus: bool
    voiceInput: bool
    asrCorrection: NotRequired[bool]


class Settings(TypedDict):
    general: GeneralSettings
    llm: LlmConfig
    tts: TtsConfig
    extensions: list[Extension]


class State(TypedDict):
    """归一化后的完整配置（`state.normalize_state` 的产物）。

    人设单独保存在 resources/soul.md。设置服务保留旧资料中的其他字段，
    因此实际读取的字典可能包含此类型以外的键。
    """

    settings: Settings
    avatarId: PortraitId


# ==================== 数据层（data/momo.db） ====================

Role = Literal["user", "assistant"]


class Memory(TypedDict):
    id: str
    content: str
    createdAt: str
    pinned: bool


class MemoryRef(TypedDict):
    """召回结果：只回 id + 原文，id 供 update/delete 使用。"""

    id: str
    content: str


class MemoryCreated(TypedDict):
    """POST /api/memories 的响应：只回新建项的定位信息。"""

    id: str
    pinned: bool


class QQMessageLabel(TypedDict):
    """A generated display label. Adjacent string parts are always verbatim."""

    type: str
    detail: NotRequired[str]
    id: NotRequired[str]


class StoredMessage(TypedDict):
    """momo.db 里的一条会话消息（落库形态，不含指令）。

    role 只会有两个值——begin_turn 写 user、append_sentence 写 assistant。
    """

    role: Role
    text: str
    displayParts: NotRequired[list[str | QQMessageLabel]]
    voices: NotRequired[list[str]]
    images: NotRequired[list[dict[str, Any]]]
    at: str
    seq: NotRequired[int]
    eventId: NotRequired[str]
    runId: NotRequired[str]
    source: NotRequired[str]
    externalMessageId: NotRequired[str | None]
    accountId: NotRequired[str]
    peerId: NotRequired[str]
    senderId: NotRequired[str]
    speakerName: NotRequired[str]
    conversationName: NotRequired[str]
    conversationKind: NotRequired[Literal["private", "group"]]


class CheckpointMeta(TypedDict):
    """存档列表项（卡片展示用）。slot 为 None 的是 auto 槽。"""

    id: str
    title: str
    auto: bool
    slot: int | None
    createdAt: str
    updatedAt: str
    preview: str


class CheckpointDetail(TypedDict):
    """存档全文（读取/覆盖往返用）。

    刻意**不继承** CheckpointMeta：preview 只是列表项的展示字段，
    `_entry()` 不产出它。注意这些类型会被 FastAPI 当 response_model 校验，
    多一个必填字段就会让端点 500。
    """

    id: str
    title: str
    auto: bool
    slot: int | None
    createdAt: str
    updatedAt: str
    summary: str
    messages: list[StoredMessage]


class CheckpointCreated(TypedDict):
    """POST /api/checkpoints 的响应：只回新存档的定位信息。"""

    id: str
    slot: int | None


class LiveTranscript(TypedDict):
    """GET /api/checkpoints/live：前端启动时恢复字幕/backlog。"""

    summary: str
    messages: list[StoredMessage]


# ==================== LLM 交互（OpenAI 兼容） ====================

ChatRole = Literal["system", "user", "assistant", "tool"]


class ToolCallFunction(TypedDict):
    name: str
    arguments: str


class ToolCall(TypedDict):
    id: str
    type: Literal["function"]
    function: ToolCallFunction


class ChatMessage(TypedDict):
    """发给 LLM 的一条消息。

    带 tool_calls 的 assistant 消息 content 为 None（OpenAI 语义）；
    role="tool" 的消息带 tool_call_id。这两个字段只在对应角色下出现，
    所以用 NotRequired——比 `total=False` 保留了 role/content 的存在性承诺。
    """

    role: ChatRole
    content: str | list[dict[str, Any]] | None
    reasoning_content: NotRequired[str]  # Ephemeral provider context, never stored.
    tool_calls: NotRequired[list[ToolCall]]
    tool_call_id: NotRequired[str]


class ToolResultMessage(TypedDict):
    """能力执行结果，回填成 role="tool" 的消息。"""

    role: Literal["tool"]
    tool_call_id: str
    content: str


class ProbeResult(TypedDict):
    """MCP server 连通性探测结果（设置页状态点）。"""

    ok: bool
    tools: int
    error: NotRequired[str]


# ==================== SSE 事件（契约见 backend/openapi.json 与 /docs） ====================

ErrorService = Literal["llm", "backend"]


class ExpressionCue(TypedDict):
    name: Face
    intensity: float
    duration: NotRequired[float]


class PerformanceCue(TypedDict):
    id: str
    offset: int
    expression: NotRequired[ExpressionCue | None]
    music: NotRequired[MusicCommand]
    mood: NotRequired[Literal["neutral", "bright", "quiet", "comfort"]]
    motion: NotRequired[Gesture]


class SentenceEvent(TypedDict):
    """一句话落账后的推送：正文已剥离指令，控制随 cues 一起下发。

    切句由后端唯一口径完成（core/sentences.py），前端不再切句。
    """

    t: Literal["sentence"]
    generation: NotRequired[int]
    no: int
    text: str
    cues: list[PerformanceCue]
    at: str
    startsSegment: NotRequired[bool]
    recalledPin: NotRequired[bool]


StageKind = Literal["recall", "note", "clock", "sight", "tune", "tools", "letter", "play"]
StagePhase = Literal["started", "returned", "changed", "checked", "empty", "failed", "pending", "unconfirmed"]


class StageActivity(TypedDict):
    t: Literal["tool_activity"]
    kind: StageKind
    phase: StagePhase


class ReplyBoundaryFallback(TypedDict):
    """Private QQ event. A malformed model marker invalidates the grouping hints."""

    t: Literal["reply_boundary_fallback"]


class ErrorEvent(TypedDict):
    t: Literal["error"]
    message: str
    service: ErrorService


class DoneEvent(TypedDict):
    t: Literal["done"]

class SettingsPatch(TypedDict, total=False):
    general: dict[str, str | int | bool]
    avatarId: PortraitId


class SettingsChangedEvent(TypedDict):
    t: Literal["settings_changed"]
    patch: SettingsPatch
    extensionsChanged: NotRequired[bool]


#: agent 层产出的事件（done 由 api 层在回合成功后追加）。
TurnEvent = StageActivity | SentenceEvent | ErrorEvent | ReplyBoundaryFallback | SettingsChangedEvent
SseEvent = StageActivity | SentenceEvent | ErrorEvent | DoneEvent | SettingsChangedEvent
