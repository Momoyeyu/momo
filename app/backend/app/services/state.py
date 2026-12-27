"""Settings admission and side effects shared by renderer commands and Pi."""

from __future__ import annotations

from typing import Any

from ..core import db, state as config
from ..core.state import RevisionConflict


def revision() -> int:
    return config.revision()


def read() -> dict[str, Any]:
    return config.get_state()


def snapshot() -> tuple[int, dict[str, Any]]:
    with config.configuration_lock:
        return config.revision(), read()


def _authorize_model(model):
    from . import vision

    if model is not None and not isinstance(model, dict):
        raise ValueError("Invalid model settings")
    if model and model.get("vision") and not vision.verified(model):
        raise ValueError("vision.notVerified")


def notify(changes: dict) -> None:
    """Run effects outside storage locks. The host can call back while reconciling."""
    if "general" in changes or "tts" in changes or "avatarId" in changes:
        from . import tts_sessions

        tts_sessions.sessions.wake()
    if "extensions" in changes:
        from .coordinator import runtime

        if runtime.started:
            from .extend import configure

            configure(config.section("extensions"))


def replace(payload: dict[str, Any], expected: int | None = None) -> int:
    with db._lock, config.configuration_lock:
        if expected is not None and expected != config.revision():
            raise RevisionConflict("Settings changed")
        settings = payload.get("settings", {})
        if not isinstance(settings, dict):
            raise ValueError("Invalid settings")
        _authorize_model(settings.get("llm"))
        config.write_state(payload)
        revision = config.revision()
    notify({"general": True, "extensions": True})
    return revision


def apply(changes: dict[str, Any], expected: int) -> int:
    with db._lock, config.configuration_lock:
        if expected != config.revision():
            raise RevisionConflict("Settings changed")
        if "llm" in changes:
            _authorize_model(changes["llm"])
        revision = config.patch_state(changes)
    if revision != expected:
        notify(changes)
    return revision


def migrate_legacy_services() -> bool:
    return config.retire_legacy_services()
