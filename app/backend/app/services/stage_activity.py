"""One local performance. A fixed vocabulary crosses the display boundary.

The Pi callback is already serialized by the broker. Nothing here guesses
an action from model text or publishes an argument, tool name or result.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from dataclasses import dataclass, field

from ..core import db
from ..models import StageActivity, StageKind, StagePhase

# The five real paper flags in the room, in left-to-right order.
FLAGS = ("journal", "tune", "sight", "tools", "play")
_KEY = "room.firsts.v2"
_LEGACY_KEY = "room.firsts.v1"
_LOG = logging.getLogger(__name__)


def _known(value: str) -> list[str]:
    try:
        data = json.loads(value)
    except (TypeError, ValueError, RecursionError):
        return []
    if not isinstance(data, list):
        return []
    return [kind for kind in FLAGS if kind in data[:len(FLAGS)]]


def _marks(conn: sqlite3.Connection) -> list[str]:
    row = conn.execute("SELECT value FROM meta WHERE key=?", (_KEY,)).fetchone()
    if row:
        return _known(row[0])
    legacy = conn.execute("SELECT value FROM meta WHERE key=?", (_LEGACY_KEY,)).fetchone()
    if not legacy:
        return []
    marks = _known(legacy[0])
    # The preview used one stamp for both searches and writes. Keep the
    # old stamp only if there is evidence of a displayed local write.
    if "journal" in marks and not conn.execute(
        """SELECT 1 FROM visible_memories m
           JOIN memory_sources ms ON ms.memory_id=m.id
           JOIN messages e ON e.event_id=ms.event_id
           JOIN runs r ON r.id=e.run_id
           WHERE m.audience='owner' AND e.visible=1
             AND r.source='meeting' AND r.status='shown' LIMIT 1"""
    ).fetchone():
        marks.remove("journal")
    conn.execute("INSERT INTO meta(key,value) VALUES(?,?)", (_KEY, json.dumps(marks)))
    return marks


def souvenirs() -> list[str]:
    """At entry migrate a legacy room once, before its next real write."""
    try:
        values = db.query("SELECT key,value FROM meta WHERE key IN (?,?)", (_KEY, _LEGACY_KEY))
        if not values:
            return []
        for row in values:
            if row["key"] == _KEY:
                return _known(row["value"])
        with db.tx() as conn:
            return _marks(conn)
    except sqlite3.Error:
        return []


@dataclass
class Proof:
    """A bounded, single-use candidate set, held inside the presentation."""
    marks: set[str] = field(default_factory=set)
    wrote_note: bool = False

    def confirm(self, run_id: str, generation: int) -> list[str]:
        """Only the full, current, visible local reply can leave a mark."""
        if not self.marks and not self.wrote_note:
            return []
        try:
            with db.tx() as conn:
                if not conn.execute(
                    """SELECT 1 FROM runs r JOIN sessions s ON s.id='live'
                       WHERE r.id=? AND r.generation=? AND r.generation=s.generation
                         AND r.source='meeting' AND r.status='shown'""",
                    (run_id, generation),
                ).fetchone():
                    return []
                earned = set(self.marks)
                if self.wrote_note and conn.execute(
                    """SELECT 1 FROM messages e JOIN memory_sources ms ON ms.event_id=e.event_id
                       JOIN visible_memories m ON m.id=ms.memory_id
                       WHERE e.run_id=? AND e.visible=1 AND m.audience='owner' LIMIT 1""",
                    (run_id,),
                ).fetchone():
                    earned.add("journal")
                previous = _marks(conn)
                fresh = [kind for kind in FLAGS if kind in earned and kind not in previous]
                if fresh:
                    conn.execute(
                        "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
                        (_KEY, json.dumps(previous + fresh)),
                    )
                return fresh
        except sqlite3.Error:
            # Presentation already succeeded. A decoration never retries a write.
            _LOG.warning("Room marks unavailable")
            return []


def category(name: str, *, extension: bool, game_window: bool) -> StageKind | None:
    if extension:
        return "tools"
    if name in {"memory_add", "memory_update", "memory_delete"}:
        return "note"
    if name in {"memory_search", "history_read"}:
        return "recall"
    if name == "common_time":
        return "clock"
    if name.startswith(("settings_", "mod_settings_")) or name == "attention_control":
        return "tune"
    if name.startswith("qq_"):
        return "letter"
    if name.startswith("minecraft_") or game_window and name.startswith("computer_"):
        return "play"
    if name.startswith(("computer_", "browser_")) or name in {"screen_observe", "image_read"}:
        return "sight"
    return None


def activity(kind: StageKind, phase: StagePhase) -> StageActivity:
    return {"t": "tool_activity", "kind": kind, "phase": phase}


def outcome(
    proof: Proof, name: str, kind: StageKind, data, *,
    changed: bool, mcp_ok: bool | None, game_action: str | None = None,
) -> StagePhase:
    """Interpret local executor contracts, not natural-language success claims."""
    if kind == "tools":
        # Text blocks never determine whether the connector succeeded.
        if mcp_ok is True:
            proof.marks.add("tools")
            return "returned"
        return "failed" if mcp_ok is False else "unconfirmed"
    if name == "memory_search":
        if not isinstance(data, list):
            return "failed"
        if not data:
            return "empty"
        if not all(isinstance(row, dict) and isinstance(row.get("id"), str)
                   and isinstance(row.get("content"), str) for row in data):
            return "unconfirmed"
        # Even five high-ranked candidates say nothing about whether the
        # model could answer. Only an acknowledged memory mutation leaves ink.
        return "checked"
    if not isinstance(data, dict) or data.get("error") or data.get("ok") is False:
        return "failed"
    if name == "history_read":
        if not isinstance(data.get("messages"), list):
            return "unconfirmed"
        return "checked" if data["messages"] else "empty"
    if kind == "note":
        if data.get("ok") is not True:
            return "failed"
        # Writes may be pending until the display transaction. Never claim
        # a save on the tool's word. At completion check its actual provenance.
        if name in {"memory_add", "memory_update"}:
            proof.wrote_note = True
        return "pending"
    if kind == "clock":
        return "returned" if data.get("local_24h") else "unconfirmed"
    if kind == "tune":
        if changed and data.get("ok") is True:
            proof.marks.add("tune")
            return "changed"
        if data.get("ok") is True or name == "attention_control" and "focus" in data:
            return "returned"
        return "unconfirmed"
    if kind == "letter":
        receipt = data.get("receipt")
        if isinstance(receipt, dict):
            if receipt.get("status") in ("completed", "delivered"):
                return "returned"
            if receipt.get("status") == "failed":
                return "failed"
        return "unconfirmed"
    if kind in {"play", "sight"}:
        task = data.get("task")
        state = task.get("state") if isinstance(task, dict) else None
        if state in ("failed", "cancelled", "rejected") or data.get("accepted") is False:
            return "failed"
        if data.get("pending") or state in ("queued", "running", "paused"):
            return "pending"
        if (data.get("historical") or data.get("duplicate") or data.get("superseded")
                or isinstance(task, dict) and task.get("historical")):
            return "unconfirmed"
        captured = (name in {"screen_observe", "computer_observe", "computer_request"} or
                    name == "minecraft_action" and game_action == "observe")
        # Reading the task journal can return a completed task from another
        # visit. Only a newly accepted operation or a new capture can count.
        played = (name == "minecraft_action" and game_action in ("submit", "follow", "play")
                  and data.get("accepted") is True and state == "completed")
        if (captured and data.get("pixelsFollow") is True) or played:
            proof.marks.add(kind)
            return "returned"
        if name == "minecraft_action" and game_action == "task" and state == "completed":
            return "returned"
        if data.get("executed") is True and data.get("verified") is not True:
            return "unconfirmed"
        if data.get("verified") is True or data.get("ok") is True or data.get("imageId") or "targets" in data:
            return "returned"
    return "unconfirmed"
