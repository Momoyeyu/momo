"""Pi tools for the active player's application preferences."""

from __future__ import annotations

import copy
import json
from collections.abc import Callable
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError

from ..core import db, state
from . import checkpoint, intro
from .prompt import conversation_lang

EXTENSION = "momo.settings"
LANGUAGE_KEYS = ("lang", "chatLang")
AUDIO_KEYS = {
    "music": ("musicVolume", "musicMuted"),
    "voice": ("voiceVolume", "voiceMuted"),
    "sfx": ("sfxVolume", "sfxMuted"),
}
GENERAL_KEYS = (*LANGUAGE_KEYS, *(key for pair in AUDIO_KEYS.values() for key in pair))


class Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


def tool_schema(model):
    """Drop documentation annotations from the model-visible schema."""
    def compact(value):
        if isinstance(value, list):
            return [compact(item) for item in value]
        if not isinstance(value, dict):
            return value
        return {
            key: {name: compact(schema) for name, schema in item.items()}
            if key in {"properties", "$defs"} else compact(item)
            for key, item in value.items()
            if key not in {"title", "default"}
        }

    return compact(model.model_json_schema())


class ReadPreferences(Arguments):
    section: Literal["language", "audio", "appearance"]


class Language(Arguments):
    interface: Literal["zh", "en", "ja"] | None = None
    dialogue: Literal["auto", "zh", "en", "ja"] | None = None


class AudioChannel(Arguments):
    enabled: StrictBool | None = None
    volume: Annotated[int, Field(ge=0, le=100)] | None = None


class Audio(Arguments):
    music: AudioChannel | None = None
    voice: AudioChannel | None = None
    sfx: AudioChannel | None = None


class UpdatePreferences(Arguments):
    language: Language | None = None
    audio: Audio | None = None
    avatarId: Annotated[str, Field(min_length=1, max_length=128)] | None = None


class PreferencesError(ValueError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


class PreferencesDenied(PreferencesError):
    def __init__(self):
        super().__init__("SETTINGS_LOCAL_ONLY", "Settings tools require the active local player's direct chat.")


@dataclass(frozen=True)
class Invocation:
    run_id: str
    generation: int
    tool: str
    publish: Callable[[dict], None]


_invocation: ContextVar[Invocation | None] = ContextVar("settings_tool_invocation", default=None)


@contextmanager
def invocation(run_id, generation, tool, publish):
    token = _invocation.set(Invocation(run_id, generation, tool, publish) if run_id else None)
    try:
        yield
    finally:
        _invocation.reset(token)


def require_local() -> Invocation:
    """Shared per-tool authority check called immediately before accessing settings."""
    from .coordinator import current_run, runtime

    call = _invocation.get()
    if (call is None or not (call.tool in tool_specs() or call.tool.startswith("mod_settings_"))
            or current_run.get() != call.run_id or checkpoint.audience() != "owner"
            or not runtime.owns_local_run(call.run_id) or intro.restricted()
            or checkpoint.generation() != call.generation or checkpoint.pi_revoked(call.run_id)):
        raise PreferencesDenied()
    return call


def read_settings():
    from .coordinator import runtime

    with runtime.condition, db._lock, state.configuration_lock:
        require_local()
        return state.load()


def apply_settings(mutator, *, change="preferences"):
    from .coordinator import runtime

    with runtime.condition, db._lock, state.configuration_lock:
        call = require_local()
        current = state.load()
        before = copy.deepcopy(current)
        receipt = mutator(current)
        if current == before:
            return receipt
        extensions_changed = change == "extensions"
        general = current["settings"]["general"]
        previous = before["settings"]["general"]
        patch = {key: general[key] for key in GENERAL_KEYS if general.get(key) != previous.get(key)}
        update = {"general": patch} if patch else {}
        if current["avatarId"] != before["avatarId"]:
            update["avatarId"] = current["avatarId"]
        state.write_state(current)
        event = {"t": "settings_changed", "patch": update}
        if extensions_changed:
            event["extensionsChanged"] = True
        call.publish(event)
    if patch:
        from . import tts_sessions

        tts_sessions.sessions.wake()
    if extensions_changed and runtime.started:
        from .extend import configure

        configure(state.load()["settings"]["extensions"])
    return receipt


def _language(current):
    general = current["settings"]["general"]
    return {"interface": general["lang"], "dialogue": general["chatLang"], "effectiveDialogue": conversation_lang(current)}


def _audio(current):
    general = current["settings"]["general"]
    audio = {}
    for name, (volume_key, mute_key) in AUDIO_KEYS.items():
        volume = general[volume_key]
        muted = general.get(mute_key) is True
        audio[name] = {"volume": volume, "muted": muted, "enabled": not muted and volume > 0}
    tts = current["settings"]["tts"]
    endpoint_key = "indexUrl" if tts.get("engine") == "index-tts" else "url"
    audio["voice"]["configured"] = bool(str(tts.get(endpoint_key) or "").strip() and str(tts.get("voice") or "").strip())
    return audio


def _avatars(current):
    return [{"id": avatar["id"], "name": avatar.get("name") or avatar["id"]}
            for avatar in current["avatars"] if isinstance(avatar, dict) and isinstance(avatar.get("id"), str)]


def _read(args):
    request = ReadPreferences.model_validate(args)
    current = read_settings()
    if request.section == "language":
        return {"ok": True, "language": _language(current)}
    if request.section == "audio":
        return {"ok": True, "audio": _audio(current)}
    return {"ok": True, "avatarId": current["avatarId"], "avatars": _avatars(current)}


def _update(args):
    request = UpdatePreferences.model_validate(args)
    language = request.language.model_dump(exclude_none=True) if request.language else {}
    audio = request.audio.model_dump(exclude_none=True) if request.audio else {}
    if not (request.avatarId or language or any(audio.values())):
        raise PreferencesError("SETTINGS_ARGUMENTS_INVALID", "Specify a setting to change.")

    def mutate(current):
        general = current["settings"]["general"]
        receipt = {"ok": True}
        if language:
            if request.language.interface is not None:
                general["lang"] = request.language.interface
            if request.language.dialogue is not None:
                general["chatLang"] = request.language.dialogue
            receipt["language"] = _language(current)
        if audio:
            for channel, settings in audio.items():
                volume_key, mute_key = AUDIO_KEYS[channel]
                if "enabled" in settings:
                    general[mute_key] = not settings["enabled"]
                if "volume" in settings:
                    general[volume_key] = settings["volume"]
                elif settings.get("enabled") is True and general[volume_key] == 0:
                    general[volume_key] = state.DEFAULT_STATE["settings"]["general"][volume_key]
            receipt["audio"] = _audio(current)
        if request.avatarId is not None:
            avatar = next((avatar for avatar in _avatars(current) if avatar["id"] == request.avatarId), None)
            if avatar is None:
                raise PreferencesError("SETTINGS_AVATAR_UNKNOWN", "Use settings_read to find an installed avatar ID.")
            current["avatarId"] = avatar["id"]
            receipt["avatar"] = avatar
        return receipt

    return apply_settings(mutate)


_TOOLS = {
    "settings_read": (
        "Read language, audio settings, or installed avatar IDs in local chat.",
        tool_schema(ReadPreferences),
        _read,
    ),
    "settings_update": (
        "Change settings only at the local player's explicit request. Dialogue:auto follows interface language. "
        "For BGM, voice or effects set audio.music/voice/sfx enabled:true to unmute, false to mute, and volume 0–100. "
        "ACT only selects music tracks. Look up avatarId with settings_read. Confirm the saved result after the tool, "
        "without claiming playback was heard.",
        tool_schema(UpdatePreferences),
        _update,
    ),
}


def tool_specs():
    from . import mcp_settings_tool

    return {**_TOOLS, mcp_settings_tool.NAME: (
        mcp_settings_tool.DESCRIPTION, mcp_settings_tool.PARAMETERS, mcp_settings_tool.execute,
    )}


def declarations(*, source):
    if source != "meeting":
        return []
    return [{"type": "function", "function": {"name": name, "description": description, "parameters": parameters}}
            for name, (description, parameters, _) in tool_specs().items()]


def execute(name, args):
    try:
        if require_local().tool != name:
            raise PreferencesDenied()
        result = tool_specs()[name][2](args)
        return result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
    except PreferencesError as error:
        return json.dumps({"ok": False, "code": error.code, "error": str(error)})
    except ValidationError:
        return '{"ok":false,"code":"SETTINGS_ARGUMENTS_INVALID","error":"Use the fields and values in the settings tool schema."}'
    except ValueError:
        return '{"ok":false,"code":"SETTINGS_ARGUMENTS_INVALID","error":"These arguments do not describe a supported settings change."}'
    except OSError:
        return '{"ok":false,"code":"SETTINGS_SAVE_FAILED","error":"The settings could not be saved."}'
