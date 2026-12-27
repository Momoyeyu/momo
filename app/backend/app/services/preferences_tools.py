"""Pi tools for the active player's application preferences."""

from __future__ import annotations

import json
from collections.abc import Callable
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Annotated, Literal, Protocol
from types import MappingProxyType
from threading import Condition

from pydantic import Field, StrictBool, ValidationError

from ..core import db, state
from ..contracts.portraits import PORTRAITS, PortraitId
from ..models.preference_tools import Arguments, PreferencesError, tool_schema
from . import checkpoint, intro, mcp_settings_tool, voice_catalog
from .run_context import current_run
from .prompt import conversation_lang

EXTENSION = "momo.settings"
LANGUAGE_KEYS = ("lang", "chatLang")
AUDIO_KEYS = {
    "music": ("musicVolume", "musicMuted"),
    "voice": ("voiceVolume", "voiceMuted"),
    "sfx": ("sfxVolume", "sfxMuted"),
}
GENERAL_KEYS = (*LANGUAGE_KEYS, *(key for pair in AUDIO_KEYS.values() for key in pair))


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
    avatarId: PortraitId | None = None


class PreferencesDenied(PreferencesError):
    def __init__(self):
        super().__init__("SETTINGS_LOCAL_ONLY", "Settings tools require the active local player's direct chat.")


class LocalSession(Protocol):
    condition: Condition

    def owns_local_run(self, run_id: str) -> bool: ...


@dataclass(frozen=True)
class Invocation:
    run_id: str
    generation: int
    tool: str
    publish: Callable[[dict], None]
    session: LocalSession
    notify: Callable[[dict], None]


_invocation: ContextVar[Invocation | None] = ContextVar("settings_tool_invocation", default=None)


@contextmanager
def invocation(run_id, generation, tool, publish, *, session: LocalSession, notify: Callable[[dict], None]):
    token = _invocation.set(Invocation(run_id, generation, tool, publish, session, notify) if run_id else None)
    try:
        yield
    finally:
        _invocation.reset(token)


def require_local() -> Invocation:
    """Shared per-tool authority check called immediately before accessing settings."""
    call = _invocation.get()
    if (call is None or not (call.tool in tool_specs() or call.tool.startswith("mod_settings_"))
            or current_run.get() != call.run_id or checkpoint.audience() != "owner"
            or not call.session.owns_local_run(call.run_id) or intro.restricted()
            or checkpoint.generation() != call.generation or checkpoint.pi_revoked(call.run_id)):
        raise PreferencesDenied()
    return call


@contextmanager
def _access():
    call = _invocation.get()
    if call is None:
        raise PreferencesDenied()
    with call.session.condition, db._lock, state.configuration_lock:
        yield require_local()


def read_settings():
    with _access():
        return state.load()


def apply_settings(mutator, *, change="preferences"):
    with _access() as call:
        current = state.load()
        settings = current["settings"]
        before = dict(settings["general"])
        avatar = current["avatarId"]
        # MCP edits replace entries, never mutate individual records.
        extensions = settings["extensions"].copy() if change == "extensions" and isinstance(settings["extensions"], list) else None
        receipt = mutator(current)
        general = settings["general"]
        patch = {key: general[key] for key in GENERAL_KEYS if general.get(key) != before.get(key)}
        public = {"general": patch} if patch else {}
        if current["avatarId"] != avatar:
            public["avatarId"] = current["avatarId"]
        modifications = dict(public)
        if extensions is not None and extensions != settings["extensions"]:
            modifications["extensions"] = settings["extensions"]
        if not modifications:
            return receipt
        state.patch_state(modifications)
        event = {"t": "settings_changed", "patch": public}
        if "extensions" in modifications:
            event["extensionsChanged"] = True
        call.publish(event)
    call.notify(modifications)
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
    choice = voice_catalog.choice(tts)
    has_ref = (str(tts.get("voice") or "").strip() if choice == "custom"
               else voice_catalog.catalog().resolve(choice, current["avatarId"]))
    audio["voice"]["configured"] = bool(str(tts.get(endpoint_key) or "").strip() and has_ref)
    return audio


def _portrait(avatar_id: PortraitId):
    return {"id": avatar_id, "name": "momo · " + avatar_id[-2:].upper()}


def _read(args):
    request = ReadPreferences.model_validate(args)
    current = read_settings()
    if request.section == "language":
        return {"ok": True, "language": _language(current)}
    if request.section == "audio":
        return {"ok": True, "audio": _audio(current)}
    return {"ok": True, "avatarId": current["avatarId"], "avatars": [_portrait(key) for key in PORTRAITS]}


def _update(args):
    if isinstance(args, dict) and isinstance(args.get("avatarId"), str) and args["avatarId"] not in PORTRAITS:
        raise PreferencesError("SETTINGS_AVATAR_UNKNOWN", "Choose a built-in portrait from settings_read.")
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
            current["avatarId"] = request.avatarId
            receipt["avatar"] = _portrait(request.avatarId)
        return receipt

    return apply_settings(mutate)


def _mcp(args):
    return mcp_settings_tool.execute(args, read=read_settings, apply=apply_settings)


_TOOLS = MappingProxyType({
    "settings_read": (
        "Read language, audio settings, or built-in portrait IDs in local chat.",
        tool_schema(ReadPreferences),
        _read,
    ),
    "settings_update": (
        "Change settings only at the local player's explicit request. Dialogue:auto follows interface language. "
        "For BGM, voice or effects set audio.music/voice/sfx enabled:true to unmute, false to mute, and volume 0–100. "
        "For audio, ACT selects the track, never the volume. Look up avatarId with settings_read. Confirm the saved result after the tool, "
        "without claiming playback was heard.",
        tool_schema(UpdatePreferences),
        _update,
    ),
    mcp_settings_tool.NAME: (mcp_settings_tool.DESCRIPTION, mcp_settings_tool.PARAMETERS, _mcp),
})


def tool_specs():
    return _TOOLS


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
