"""First-meeting and setup records share the caller's SQLite transaction.

Only the record layer updates a tentative name when its display receipt arrives.
It never calls a model, opens a new transaction, or consults runtime ownership.
"""

from __future__ import annotations

import json
from sqlite3 import Connection

from . import vectors

MEETING = "first_meeting"
INTRO = "intro_v1"


def _read(c: Connection, key: str) -> dict | None:
    row = c.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return json.loads(row["value"]) if row else None


def read(c: Connection) -> dict | None:
    return _read(c, MEETING)


def read_intro(c: Connection) -> dict | None:
    return _read(c, INTRO)


def save_intro(c: Connection, value: dict):
    c.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (INTRO, json.dumps(value)))


def phase(c: Connection) -> str:
    value = read_intro(c)
    return value["phase"] if value else "completed"


def generation(c: Connection) -> int:
    return int(c.execute("SELECT generation FROM sessions WHERE id='live'").fetchone()[0])


def save(c: Connection, value: dict):
    c.execute(
        "INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",
        (MEETING, json.dumps(value, ensure_ascii=False)),
    )


def discard_reply(c, value):
    pending = value.pop("pendingReply", None)
    if pending and pending.get("memoryId"):
        # An unobserved name is only a tentative, source-bound fact. Retiring its
        # reply must not leave an invisible duplicate behind for the next attempt.
        c.execute("DELETE FROM memories WHERE id=?", (pending["memoryId"],))
        vectors.drop(c, pending["memoryId"])


def apply_displayed(c, run_id, *, allow_retired=False):
    """Commit first-meeting progress in the same transaction as display ACK."""
    value = read(c)
    if not value:
        return
    pending = value.get("pendingReply")
    observed = value.get("observedReply")
    outcome = next(
        (item for item in (pending, observed) if item and item["runId"] == run_id),
        None,
    )
    if not outcome:
        return
    gen = generation(c)
    expected = outcome["generation"]
    if expected != gen and not (allow_retired and expected == gen - 1):
        return
    shown = bool(
        c.execute(
            "SELECT 1 FROM messages WHERE run_id=? AND role='assistant' AND visible=1 LIMIT 1",
            (run_id,),
        ).fetchone()
    )
    if not shown:
        if allow_retired:
            if outcome is pending:
                discard_reply(c, value)
            else:
                if outcome.get("memoryId"):
                    c.execute("DELETE FROM memories WHERE id=?", (outcome["memoryId"],))
                    vectors.drop(c, outcome["memoryId"])
                    if value.get("memoryId") == outcome["memoryId"]:
                        value.pop("memoryId", None)
                value.pop("observedReply", None)
            value.update(stage=outcome["previousStage"], generation=gen)
            save(c, value)
        return
    if outcome is pending:
        value.update(stage=outcome["stage"], generation=gen)
        if outcome.get("memoryId"):
            value["memoryId"] = outcome["memoryId"]
        value["observedReply"] = dict(outcome, generation=gen)
        value.pop("pendingReply", None)
        save(c, value)


def rebind_generation(c):
    """Keep saved onboarding progress while retiring old reply ownership."""
    value = read(c)
    if not value:
        return
    gen = generation(c)
    pending = value.get("pendingReply")
    if pending and pending["generation"] != gen:
        discard_reply(c, value)
    if value["stage"] in {"asking", "clarifying"}:
        value.update(generation=gen, claim=None, lease=0)
    save(c, value)


def load(c: Connection) -> tuple[dict, int]:
    value = read(c)
    if value is None:
        existing = (
            c.execute("SELECT 1 FROM messages LIMIT 1").fetchone()
            or c.execute("SELECT 1 FROM memories WHERE pinned=0 LIMIT 1").fetchone()
            or c.execute("SELECT 1 FROM sessions WHERE id!='live' LIMIT 1").fetchone()
        )
        value = {"version": 1, "stage": "legacy" if existing else "new"}
        save(c, value)
    gen = generation(c)
    if (
        value["stage"] in {"asking", "clarifying"}
        and value.get("generation") != gen
        and phase(c) == "completed"
    ):
        value.update(stage="skipped", claim=None)
        save(c, value)
    return value, gen
