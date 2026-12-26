"""First-run policy. UI progress never grants runtime capabilities."""
from __future__ import annotations

import hashlib
import json

from ..core import db, state
from . import llm
from ..models import first_meeting
from ..models.first_meeting import read_intro as _read, save_intro as _save

TOOL = {
    "type": "function",
    "function": {
        "name": "intro_connection_check",
        "description": "Confirm this connection check by calling this function with ok=true.",
        "parameters": {
            "type": "object",
            "properties": {"ok": {"type": "boolean"}},
            "required": ["ok"],
            "additionalProperties": False,
        },
    },
}
CONFIGURATION_PHASES = {"setup", "tts", "await_boot", "naming"}


def fingerprint(config):
    # Vision is separately verified and does not change the intro tool handshake.
    fields = {key: value for key, value in config.items() if key != "vision"}
    return hashlib.sha256(json.dumps(fields, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _name_note(c, progress):
    """The guide can only point at an item the owner's notebook can show."""
    return c.execute(
        "SELECT pinned FROM visible_memories WHERE id=? AND audience='owner'",
        (progress.get("memoryId"),),
    ).fetchone()


def _resume_name(c, progress):
    """Repair the specific lost receipt left by older builds, never a deleted note."""
    target = progress.get("memoryId")
    meeting = first_meeting.read(c) or {}
    if (
        target
        and meeting.get("stage") == "completed"
        and meeting.get("memoryId") == target
        and c.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('intro_runs','run_audiences')"
        ).fetchone()[0] == 2
    ):
        # Only the guide sets display_text on the player's own submitted message.
        # Neither a generated reply nor any other failed input is a receipt.
        c.execute(
            """UPDATE messages SET visible=1, status='shown'
               WHERE session_id='live' AND source='meeting' AND role='user'
                 AND visible=0 AND display_text=text
                 AND run_id IN (SELECT i.run_id FROM intro_runs i
                                JOIN run_audiences a ON a.run_id=i.run_id WHERE a.audience='owner')
                 AND event_id IN (SELECT s.event_id FROM memory_sources s
                                  JOIN memories m ON m.id=s.memory_id
                                  LEFT JOIN memory_audiences a ON m.id=a.memory_id
                                  WHERE m.id=? AND coalesce(a.audience,'owner')='owner')
                 AND NOT EXISTS (SELECT 1 FROM suppressed_sources s WHERE s.event_id=messages.event_id)""",
            (target,),
        )
        if _name_note(c, progress):
            return

    # A removal or an incomplete backup must not recreate a personal fact.
    # Keep the verified setup, and let the player supply a new nickname.
    progress.pop("memoryId", None)
    progress.update(phase="naming", nameMissing=True)
    _save(c, progress)
    first_meeting.save(
        c,
        {"version": 1, "stage": "asking", "generation": first_meeting.generation(c), "openingStopped": True},
    )


def initialize():
    with db._lock:
        current = _read(db.conn())
        if current is not None:
            if current["phase"] == "memory" and not _name_note(db.conn(), current):
                with db.tx() as c:
                    _resume_name(c, current)
            return
        with db.tx() as c:
            meeting, _ = first_meeting.load(c)
            legacy = meeting["stage"] in {"completed", "skipped", "legacy"}
            resumed = meeting["stage"] in {"asking", "clarifying"}
            value = {
                "version": 1,
                "phase": "completed" if legacy else "naming" if resumed else "setup",
                "legacy": legacy,
                "languageConfirmed": legacy or resumed,
            }
            if resumed:
                value["configuration"] = fingerprint(state.section("llm"))
            _save(c, value)


def status():
    initialize()
    with db._lock:
        value = _read(db.conn())
        stamp = value.pop("configuration", None)
        value["configurationValid"] = stamp is not None and stamp == fingerprint(state.section("llm"))
        return value


def phase():
    # Initialization is explicit at startup, never inside an existing DB callback.
    with db._lock:
        return first_meeting.phase(db.conn())


def restricted():
    return phase() != "completed"


def can_boot():
    with db._lock:
        value = _read(db.conn())
        if value is None or value["phase"] == "completed":
            return True
        return value["phase"] in {"await_boot", "naming"} and value.get("configuration") == fingerprint(state.section("llm"))


def confirm_language(lang):
    if lang not in {"zh", "en", "ja"}:
        raise ValueError("Invalid language")
    initialize()
    with db.tx() as c:
        value = _read(c)
        if value["phase"] != "setup":
            raise ValueError("Language step already completed")
        state.patch_state({"general": {"lang": lang, "chatLang": "auto"}})
        value["languageConfirmed"] = True
        _save(c, value)
    return status()


def _check_tool_call(config):
    prompt = "Call intro_connection_check with ok=true. This is only a connection test."
    result = llm.chat_completion(config, [{"role": "user", "content": prompt}], tools=[TOOL])
    try:
        [call] = result.get("tool_calls") or []
        function = call["function"]
        if function["name"] != TOOL["function"]["name"] or json.loads(function["arguments"]) != {"ok": True}:
            raise ValueError("Invalid connection check result")
    except (AttributeError, ValueError, KeyError, TypeError) as error:
        raise ValueError("Model must support tool calls") from error


def verify(config):
    initialize()
    with db._lock:
        value = _read(db.conn())
        if not value.get("languageConfirmed"):
            raise ValueError("Confirm interface language first")
        if value["phase"] not in CONFIGURATION_PHASES:
            raise ValueError("Configuration step is not active")
        original = state.section("llm")
    if not config.get("url", "").strip() or not config.get("model", "").strip():
        raise ValueError("Configure model API and model name")
    original_stamp = fingerprint(original)
    candidate = {**original, **config}
    if any(candidate.get(key) != original.get(key) for key in ("url", "key", "model")):
        candidate["vision"] = False
    stamp = fingerprint(candidate)
    if value["phase"] != "setup" and stamp != original_stamp:
        raise ValueError("Save the current configuration first")

    # No locks are held while contacting a provider. Recheck both versions before committing.
    _check_tool_call(config)
    with db.tx() as c, state.configuration_lock:
        value = _read(c)
        if original_stamp != fingerprint(state.section("llm")) or value["phase"] not in CONFIGURATION_PHASES:
            raise ValueError("Configuration changed; check again")
        if stamp != original_stamp:
            if value["phase"] != "setup":
                raise ValueError("Configuration step is no longer active")
            state.patch_state({"llm": candidate})
        value["configuration"] = stamp
        if value["phase"] == "setup":
            value["phase"] = "tts"
        _save(c, value)
    return status()


def name_saved(c, memory_id):
    value = _read(c)
    if value is not None and value["phase"] != "completed":
        # This is a receipt for the player's own submission. The assistant
        # greeting is separate and becomes visible only on its own display ACK.
        c.execute(
            """UPDATE messages SET visible=1,display_text=text,status='shown'
               WHERE session_id='live' AND source='meeting' AND role='user'
                 AND event_id IN (SELECT event_id FROM memory_sources WHERE memory_id=?)""",
            (memory_id,),
        )
        value.pop("nameMissing", None)
        value.update(phase="memory", memoryId=memory_id)
        _save(c, value)


def finish(runtime):
    initialize()
    with runtime.condition:
        if runtime.mode != "dormant" or runtime.owner or runtime.active or runtime.presentation:
            raise ValueError("Wait for the first activity to stop")
        with db.tx() as c:
            value = _read(c)
            if value["phase"] == "completed":
                return {"phase": "completed"}
            if value["phase"] != "return_title":
                raise ValueError("Remember the name first")
            # Invalidate in-flight compression and rebuild from eligible ledger rows.
            c.execute("UPDATE sessions SET summary='',summary_cursor=-1,summary_version=summary_version+1 WHERE id='live'")
            value["phase"] = "celebration"
            _save(c, value)
    return status()


def did_boot():
    with db.tx() as c:
        value = _read(c)
        if value and value["phase"] == "await_boot":
            value["phase"] = "naming"
            _save(c, value)


def invalidate_configuration(attempted_config):
    with db.tx() as c:
        value = _read(c)
        if value and value["phase"] in {"await_boot", "naming"} and value.get("configuration") == fingerprint(attempted_config):
            value.pop("configuration", None)
            _save(c, value)


def complete_tts():
    with db.tx() as c:
        value = _read(c)
        if not value or value["phase"] != "tts":
            raise ValueError("TTS step is not active")
        value["phase"] = "await_boot"
        _save(c, value)
    return status()


def confirm_memory():
    with db.tx() as c:
        value = _read(c)
        if not value or value["phase"] != "memory":
            raise ValueError("Memory step is not active")
        row = _name_note(c, value)
        if not row or not row["pinned"]:
            raise ValueError("Pin the name memory first")
        value["phase"] = "return_title"
        _save(c, value)
    return status()


def acknowledge():
    with db.tx() as c:
        value = _read(c)
        if not value or value["phase"] != "celebration":
            raise ValueError("Finish the introduction first")
        value["phase"] = "completed"
        _save(c, value)
    return status()
