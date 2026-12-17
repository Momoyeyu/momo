"""Match Pi's proposed gaze/follow IDs to the evidence that actually reached it.

The model chooses the action, individual and duration. A player-specified
species can only narrow that choice. Neither prose nor a display name can
supply an ID, authorize motion or trigger a replacement action.
"""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
import json
import re


# Common unambiguous labels in the three UI languages. A literal registry
# name works for any mod. Never translate a mob's custom name as its type.
_LABELS = {
    "villager": ("村民", "村人", "むらびと"),
    "wandering_trader": ("流浪商人", "行商人"),
    "player": ("玩家", "プレイヤー"),
    "cow": ("奶牛", "牛", "ウシ"),
    "sheep": ("绵羊", "羊", "ヒツジ"),
    "horse": ("马", "馬", "ウマ"),
    "donkey": ("驴", "ロバ"),
    "pig": ("猪", "豚", "ブタ"),
    "chicken": ("小鸡", "鸡", "鶏", "ニワトリ"),
    "cat": ("猫", "ネコ"),
    "wolf": ("狼", "オオカミ"),
    "fox": ("狐狸", "キツネ"),
    "rabbit": ("兔子", "ウサギ"),
    "bee": ("蜜蜂", "ミツバチ"),
    "parrot": ("鹦鹉", "オウム"),
    "panda": ("熊猫", "パンダ"),
    "llama": ("羊驼", "ラマ"),
    "goat": ("山羊", "ヤギ"),
    "turtle": ("海龟", "カメ"),
    "iron_golem": ("铁傀儡", "アイアンゴーレム"),
    "zombie_villager": ("僵尸村民", "ゾンビ村人"),
    "mooshroom": ("哞菇", "ムーシュルーム"),
    "zombie": ("僵尸", "ゾンビ"),
    "creeper": ("苦力怕", "クリーパー"),
    "skeleton": ("骷髅", "スケルトン"),
}
_REGISTRY = re.compile(r"[a-z0-9_.-]{1,64}:[a-z0-9_./-]{1,96}")
_ALIASES = {
    name: "minecraft:" + kind
    for kind, labels in _LABELS.items()
    for name in (*labels, kind.replace("_", " "), kind.replace("_", " ") + "s")
}
# Longest label wins, for example "zombie villager" over "villager".
_NAMES = sorted(_ALIASES, key=len, reverse=True)
_WORDS = re.compile(
    r"(?<![a-z0-9_.-])(?=[a-z_])" + _REGISTRY.pattern + r"(?<![.])|"
    r"(?<![a-z0-9_:])(?:" + "|".join(name for name in _NAMES if name.isascii()) + r")(?![a-z0-9_])|"
    + "|".join(name for name in _NAMES if not name.isascii())
)
_CLAUSES = re.compile(r"[。？！，、,;；!?\n]|\.\s")
_INDIRECT = re.compile(
    r"\b(?:don't|not|except|instead of|away from|named|called)\b|别|不要|避开|远离|远一点|叫做|名叫|以外|じゃなく"
)
_PERSONAL = re.compile(r"\b(?:follow|look at|turn to) me\b|(?:跟(?:着|随|在)?|看向|转向|面向)我(?!旁|身边的|附近)|私に(?:ついて|向い)")
_NOUN_END = re.compile(r"(?:[\s，。！？、,.!?]|$|走|跑|看|[0-9]|[をがにはのへと]|だけ)")
_REFERENCE = re.compile(r"\b(?:near|behind|beside|by|of|next to|in front of)\s+(?:the |a |an )?$")


def requested_kind(text: str) -> str | None:
    """Only an explicit, unambiguous type can narrow the set of live IDs."""
    text = text.casefold()
    if _PERSONAL.search(text):
        return None
    kinds = set()
    for clause in _CLAUSES.split(text):
        if _INDIRECT.search(clause):
            continue
        for match in _WORDS.finditer(clause):
            name = match[0]
            # Avoid the landmark in "the horse near the villager" and
            # unrelated single characters in words such as 马上.
            if (_REFERENCE.search(clause[:match.start()])
                    or clause.startswith(("旁", "的", "附近", "身边", "后面", "前面", "の隣", "の横", "の前", "の後", "の近", "'s"), match.end())
                    or len(name) == 1 and not _NOUN_END.match(clause, match.end())):
                continue
            kinds.add(_ALIASES.get(name, name))
    return next(iter(kinds)) if len(kinds) == 1 else None


def visible_types(rows):
    return sorted({row["type"] for row in rows if isinstance(row, dict)
                   and isinstance(row.get("type"), str) and _REGISTRY.fullmatch(row["type"])})


def _projected_scene(messages, read_id, event_prefix):
    """No event fallback when a later tool read was folded or had an error."""
    for row in reversed(messages):
        value = row.get("content")
        if not isinstance(value, str):
            continue
        if read_id is not None:
            if row.get("role") != "tool" or row.get("tool_call_id") != read_id:
                continue
        elif event_prefix and row.get("role") == "system" and value.startswith(event_prefix):
            value = value[len(event_prefix):]
        else:
            continue
        try:
            return json.loads(value)
        except ValueError:
            return None
    return None


def _identities(data):
    """Only registry types and integer IDs can identify a visible target."""
    seen = {}
    if (not isinstance(data, dict) or data.get("error") or data.get("superseded")
            or data.get("sceneObservationRequired") or data.get("screen") != "world"
            or not isinstance(data.get("visibleEntities"), list)):
        return seen
    for row in data["visibleEntities"]:
        if not isinstance(row, dict):
            continue
        ident, kind = row.get("entityId"), row.get("type")
        if type(ident) is not int or not 1 <= ident <= 2147483647:
            continue
        if ident in seen or not isinstance(kind, str) or not _REGISTRY.fullmatch(kind):
            seen[ident] = ""  # An ambiguous ID cannot select either target.
        else:
            seen[ident] = kind
    return seen


def _targets(command):
    """Keep structural and numeric validation in the shared skill contract."""
    steps = (command,)
    args = command.get("args")
    if command.get("skill") == "plan" and isinstance(args, dict):
        steps = args.get("steps")
        if args.get("mode") == "preview" or not isinstance(steps, list):
            return
    for step in steps:
        if not isinstance(step, dict) or step.get("skill") not in ("follow", "lookAt"):
            continue
        values = step.get("args")
        if isinstance(values, dict) and "entityId" in values:
            yield values["entityId"]


@dataclass
class EntityTargets:
    """One Pi turn. Keep only the intersection of a real read and its projection."""

    scope: tuple
    kind: str | None = None
    visible: dict[int, str] = field(default_factory=dict)
    players: set[str] = field(default_factory=set)
    view: int | None = None
    _receipt: tuple | None = None

    def record(self, data, scope):
        """Called under the host control lock, before compaction or text projection."""
        self.scope = scope
        self._receipt = (data.get("observedAt"), data.get("entityView"), _identities(data))
        self.visible.clear()
        self.players.clear()
        self.view = None

    def publish(self, messages, read_id=None, event_prefix=None):
        self.visible.clear()
        self.players.clear()
        self.view = None
        data = _projected_scene(messages, read_id, event_prefix)
        visible = _identities(data)
        if not visible:
            return
        view = data.get("entityView")
        if read_id is not None:
            if self._receipt is None or self._receipt[:2] != (data.get("observedAt"), view):
                return
            seen = self._receipt[2]
            visible = {ident:kind for ident, kind in visible.items() if seen.get(ident) == kind}
        if not visible:
            return
        self.visible = visible
        if type(view) is int and view > 0:
            self.view = view
        for row in data["visibleEntities"]:
            if (isinstance(row, dict) and type(row.get("entityId")) is int
                    and visible.get(row["entityId"]) == "minecraft:player" and isinstance(row.get("name"), str)):
                self.players.add(row["name"])

    def permits(self, command, scope):
        for ident in _targets(command):
            kind = self.visible.get(ident) if type(ident) is int else None
            if scope != self.scope or not kind or (self.kind and kind != self.kind):
                return False
        return True


# Only bind inside a Pi callback. Other API consumers have their own authority.
_current = ContextVar("minecraft_targets", default=None)


@contextmanager
def projected_targets(targets):
    token = _current.set(targets)
    try:
        yield
    finally:
        _current.reset(token)


def record_read(result, scope):
    targets = _current.get()
    if targets is not None:
        targets.record(result, scope)


def permits_submission(command, scope):
    targets = _current.get()
    return targets is None or targets.permits(command, scope)


def permits_player(player, scope):
    targets = _current.get()
    return targets is None or (scope == targets.scope and targets.kind in (None, "minecraft:player")
                               and player in targets.players)


def submission_view(command):
    targets = _current.get()
    if targets is None or next(_targets(command), None) is None:
        return None
    # Zero is deliberately invalid on a modern adapter, never borrow the view
    # most recently read by another observer.
    return targets.view or 0
