"""Mutable views over a revisioned settings snapshot.

The desktop application core owns SQLite. The standalone HTTP adapter keeps
supporting editable YAML, also used for migration and portable backups.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import tempfile
import threading
from datetime import date
from functools import lru_cache
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import yaml

from ..contracts.portraits import DEFAULT_AVATAR, PORTRAITS
from . import runtime_link

# Serialize configuration replacement with intro validation/Boot admission.
configuration_lock = threading.RLock()

if TYPE_CHECKING:
    from ..models import State


# Data locations are scoped to the owning application instance.
DATA_DIR = Path(
    os.environ.get("MOMO_DATA_DIR")
    or (Path(__file__).resolve().parent.parent.parent / "data")
)
STATE_PATH = DATA_DIR / "momo.yaml"

DEFAULT_STATE: dict[str, Any] = {
    "settings": {
        "general": {
            "lang": "zh",
            "chatLang": "auto",
            "dialogOpacity": 66,
            "textSpeed": 60,
            "sentenceSpeed": 60,
            "voiceVolume": 100,
            "sfxVolume": 35,
            "musicVolume": 22,
            "sfxMuted": False,
            "musicMuted": False,
            "soundPalette": "warm",
            "showStatus": True,
            "voiceInput": True,
            "asrCorrection": False,
        },
        "llm": {"url": "", "key": "", "model": "", "thinking": False},
        "tts": {"engine": "gpt-sovits", "url": "", "key": "", "voice": "", "prompt": ""},
        # MCP 拓展清单（{name,transport,enabled} + stdio{command,args,env} / http{endpoint,headers}）
        "extensions": [],
    },
    "avatarId": DEFAULT_AVATAR,
}


def _fill_defaults(target: dict, defaults: dict) -> None:
    for key, default in defaults.items():
        value = target.get(key)
        if value is None:
            target[key] = copy.deepcopy(default)
        elif isinstance(default, dict) and isinstance(value, dict):
            _fill_defaults(value, default)


def _profile(raw: dict[str, Any]) -> dict[str, Any]:
    """Project old profiles without modifying the source document on read."""
    invalid = "avatarId" in raw and raw["avatarId"] not in PORTRAITS
    if not invalid and "avatars" not in raw:
        return raw
    profile = raw.copy()
    profile.pop("avatars", None)
    if invalid:
        profile["avatarId"] = DEFAULT_AVATAR
    return profile


def _retire_remote_services(state: dict[str, Any]) -> dict[str, Any]:
    """Retire ASR/embedding endpoints and credentials without mutating callers."""
    clean = copy.deepcopy(state) if isinstance(state, dict) else {}
    settings = clean.get("settings")
    if isinstance(settings, dict):
        settings.pop("asr", None)
        settings.pop("embedding", None)
    return clean


def normalize_state(state: dict[str, Any] | None) -> State:
    """任意（可能残缺）state → 合并默认值后的完整 state。

    这是**形状保证边界**：返回值的字段必然齐全，因此下游消费方
    （services/turn、services/compress、memory、services/prompt）直接下标访问即可，
    不需要 `(state.get("settings") or {}).get(...) or {}` 那层防御。
    """
    merged = _retire_remote_services(_profile(state) if isinstance(state, dict) else {})
    _fill_defaults(merged, DEFAULT_STATE)
    settings = merged.get("settings")
    if not isinstance(settings, dict):
        settings = merged["settings"] = copy.deepcopy(DEFAULT_STATE["settings"])
    if not isinstance(settings.get("llm"), dict):
        settings["llm"] = copy.deepcopy(DEFAULT_STATE["settings"]["llm"])
    general = settings.get("general")
    if isinstance(general, dict):
        general["asrCorrection"] = general.get("asrCorrection") is True
    settings["llm"]["thinking"] = settings["llm"].get("thinking") is True
    return merged


@lru_cache(maxsize=1)
def _parse_snapshot(contents: str):
    """Cache only the last document. Reads still observe edits and atomic restores immediately."""
    try:
        raw = yaml.safe_load(contents)
    except Exception:
        # Explicit YAML scalar tags can raise plain Python constructor errors.
        return None, None
    if isinstance(raw, dict):
        profile = _profile(raw)
        return profile, normalize_state(profile)
    return None, None


def _yaml_snapshot(*, migrating=False):
    """Web reads are tolerant. A failed migration must leave SQLite unseeded for retry."""
    try:
        contents = STATE_PATH.read_text(encoding="utf-8")
    except FileNotFoundError:
        return None, None
    except (OSError, UnicodeError):
        if migrating:
            raise OSError("Cannot read momo.yaml. Check file access and UTF-8 encoding before retrying.") from None
        return None, None
    snapshot = _parse_snapshot(contents)
    if migrating and snapshot[0] is None:
        raise ValueError("Invalid settings. Repair momo.yaml before retrying the upgrade.")
    return snapshot


def _legacy_document():
    raw, _ = _yaml_snapshot(migrating=True)
    if raw is None:
        return None
    clean = _retire_remote_services(raw)
    # Preserve YAML timestamps in the same ISO form used by the Web API.
    # Reject circular aliases and non-finite scalars before seeding SQLite.
    def scalar(value):
        if isinstance(value, date):
            return value.isoformat()
        raise TypeError("Unsupported YAML value")

    try:
        document = json.dumps(clean, allow_nan=False, ensure_ascii=False, default=scalar)
        return json.loads(document.encode("utf-8"))
    except (TypeError, ValueError, RecursionError):
        raise ValueError("Invalid settings. Repair momo.yaml before retrying the upgrade.") from None


class RevisionConflict(ValueError):
    """The editor is based on an earlier snapshot."""


_committed = None
# A restored standalone profile may have byte-identical YAML and a different
# recording. The desktop store already advances its revision on restore.
_restore_generation = 0


def _accept(snapshot):
    global _committed
    raw = snapshot["state"]
    _committed = (snapshot["revision"], raw, normalize_state(raw) if raw is not None else None)
    if snapshot.get("conflict"):
        raise RevisionConflict("Settings changed")
    return _committed


def _core_snapshot():
    if _committed is not None:
        return _committed
    # The desktop core requests YAML only for an uninitialized database. A stale
    # legacy file is never parsed or sent once an SQLite record exists.
    opened = runtime_link.call("settings.open", {"defaults": DEFAULT_STATE})
    if opened.get("needsLegacy"):
        opened = runtime_link.call("settings.open", {"legacy": _legacy_document()})
    return _accept(opened)


def _snapshot():
    with configuration_lock:
        if runtime_link.managed():
            return _core_snapshot()[1:]
        return _yaml_snapshot()


def revision() -> int:
    with configuration_lock:
        if runtime_link.managed():
            return _core_snapshot()[0]
        # A user can edit a standalone web profile with an ordinary text editor.
        try:
            contents = STATE_PATH.read_bytes()
        except FileNotFoundError:
            if not _restore_generation:
                return 0
            contents = b""
        digest = hashlib.blake2b(contents, digest_size=6, salt=_restore_generation.to_bytes(8, "big"))
        return int.from_bytes(digest.digest(), "big")


def close_settings() -> None:
    """Release SQLite before the archive service swaps or restores profile directories."""
    global _committed, _restore_generation
    with configuration_lock:
        _committed = None
        _restore_generation += 1
        if runtime_link.managed():
            runtime_link.call("settings.close", {})


def begin_restore() -> bool:
    """Hold the published desktop projection and close the memory reader before a swap."""
    if not runtime_link.managed():
        return False
    with configuration_lock:
        _core_snapshot()
        try:
            runtime_link.call("settings.beginRestore", {})
        except (OSError, RuntimeError):
            # The acknowledgment may have been lost after the reader was suspended.
            if runtime_link.call("settings.restoreStatus", {}).get("restoring"):
                finish_restore()
            raise
    return True


def finish_restore() -> None:
    """Commit the projection only after the profile and its capabilities are ready."""
    with configuration_lock:
        expected = _core_snapshot()[0]
        try:
            runtime_link.call("settings.finishRestore", {"revision": expected})
        except (OSError, RuntimeError):
            # Never roll back a profile already published to the renderer just
            # because the response was lost. The private pipe is ordered.
            status = runtime_link.call("settings.restoreStatus", {})
            if status.get("restoring") is not False or status.get("revision") != expected:
                raise


def _commit(method, **change):
    global _committed
    try:
        snapshot = runtime_link.call(method, {"baseRevision": revision(), **change})
    except RuntimeError as error:
        # If a receipt was lost, the next access must re-read the committed row.
        _committed = None
        raise OSError("The settings service is unavailable") from error
    return _accept(snapshot)[0]


def load() -> State:
    """Return an independent, mutable copy for this request."""
    _, normalized = _snapshot()
    return copy.deepcopy(normalized if normalized is not None else DEFAULT_STATE)


def section(name: Literal["general", "llm", "tts", "extensions"]) -> Any:
    """Read one section without copying unrelated settings."""
    _, normalized = _snapshot()
    return copy.deepcopy((normalized if normalized is not None else DEFAULT_STATE)["settings"][name])


def voice_settings():
    """Keep the portrait and speech profile on one revision without copying the entire state."""
    _, snapshot = _snapshot()
    profile = snapshot if snapshot is not None else DEFAULT_STATE
    return copy.deepcopy(profile["settings"]["tts"]), profile["avatarId"]


def read_state() -> dict[str, Any] | None:
    """Read the application profile including unrelated opaque fields."""
    raw, _ = _snapshot()
    return copy.deepcopy(raw)


def write_state(state: dict[str, Any]) -> None:
    """Replace the document through the active storage adapter."""
    with configuration_lock:
        if "avatars" in state or ("avatarId" in state and state["avatarId"] not in PORTRAITS):
            raise ValueError("Invalid character selection")
        clean = _retire_remote_services(state)
        if runtime_link.managed():
            _commit("settings.commit", state=clean)
            return
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=DATA_DIR,
                                             prefix=".momo-", suffix=".yaml", delete=False) as stream:
                temporary = Path(stream.name)
                stream.write(yaml.safe_dump(clean, allow_unicode=True, sort_keys=False))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, STATE_PATH)
            _parse_snapshot.cache_clear()
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)


def patch_state(changes: dict[str, Any]) -> int:
    """Apply an admitted editor or Pi change without replacing unrelated sections."""
    with configuration_lock:
        if runtime_link.managed():
            return _commit("settings.patch", patch=changes)
        current = load()
        for name, value in changes.items():
            if name == "general":
                current["settings"]["general"].update(value)
            elif name in {"llm", "tts", "extensions"}:
                current["settings"][name] = value
            elif name == "avatarId" and value in PORTRAITS:
                current[name] = value
            else:
                raise ValueError("Unknown settings field")
        write_state(current)
        return revision()


def export_yaml() -> bytes:
    """Project the current committed document into the original portable format."""
    with configuration_lock:
        if not runtime_link.managed() and STATE_PATH.exists():
            # Preserve comments and formatting in editable, up-to-date profiles.
            contents = STATE_PATH.read_bytes()
            try:
                source = yaml.safe_load(contents)
            except (yaml.YAMLError, ValueError, TypeError, KeyError):
                return contents
            raw = _profile(source) if isinstance(source, dict) else source
            if raw is source:
                return contents
        else:
            raw = read_state()
        return yaml.safe_dump(raw if raw is not None else DEFAULT_STATE, allow_unicode=True).encode("utf-8")


def retire_legacy_services() -> bool:
    """One-time startup cleanup of retired credentials from an existing config."""
    raw = read_state()
    if raw is None:
        return False
    clean = _retire_remote_services(raw)
    if clean == raw:
        return False
    write_state(clean)
    return True


def get_state() -> dict[str, Any]:
    """Preserve the historical empty-profile response for first-run setup."""
    _, normalized = _snapshot()
    return copy.deepcopy(normalized) if normalized is not None else {}
