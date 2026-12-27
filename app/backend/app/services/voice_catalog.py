"""Shipped voice assets. Read only the reviewed files named by the release manifest."""

from __future__ import annotations

import hashlib
import io
import json
import re
import wave
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from ..contracts.portraits import PORTRAITS

ROOT = Path(__file__).resolve().parents[2] / "resources" / "voices"
LANGUAGES = ("zh", "en", "ja")
MAX_WAV_BYTES = 1_000_000  # 10 seconds, mono, 48 kHz, 16-bit, including header.
_ID = re.compile(r"[a-z][a-z0-9-]{0,47}")


def choice(settings: dict) -> str:
    """An existing recording or transcript always wins when opening an older profile."""
    if "voiceChoice" not in settings:
        return "custom" if settings.get("voice") or settings.get("prompt") else "follow"
    value = settings["voiceChoice"]
    return value if isinstance(value, str) else ""


@dataclass(frozen=True)
class Preset:
    id: str
    names: dict[str, str]
    language: str
    transcript: str
    path: Path
    digest: str
    notice: Path

    def sample(self) -> tuple[int, bytes]:
        return _sample(self.path, self.digest, _stamp(self.path, MAX_WAV_BYTES))


@dataclass(frozen=True)
class Catalog:
    voices: dict[str, Preset]
    portraits: dict[str, str]

    def resolve(self, selection: str, portrait: str) -> Preset | None:
        key = self.portraits.get(portrait, "") if selection == "follow" else selection
        return self.voices.get(key)


def _stamp(path: Path, maximum: int):
    if path.is_symlink() or not path.is_file():
        raise ValueError("Expected a regular voice asset")
    stat = path.stat()
    if not 0 < stat.st_size <= maximum:
        raise ValueError("Invalid voice asset size")
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


@lru_cache(maxsize=8)
def _sample(path: Path, digest: str, stamp: tuple) -> tuple[int, bytes]:
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError("Voice checksum mismatch")
    with wave.open(io.BytesIO(data), "rb") as wav:
        rate, frames = wav.getframerate(), wav.getnframes()
        if (wav.getnchannels(), wav.getsampwidth(), wav.getcomptype()) != (1, 2, "NONE"):
            raise ValueError("Expected mono PCM16")
        if not 16_000 <= rate <= 48_000 or not 3 * rate <= frames <= 10 * rate:
            raise ValueError("Unsupported reference sample rate or duration")
        pcm = wav.readframes(frames)
        if len(pcm) != frames * 2 or not any(pcm):
            raise ValueError("Truncated or empty reference")
    return rate, pcm


@lru_cache(maxsize=4)
def _manifest(path: Path, stamp: tuple) -> dict:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict) or not isinstance(value.get("voices"), list) or not isinstance(value.get("portraits"), dict):
        raise ValueError("Invalid voice manifest")
    return value


def _preset(root: Path, entry: dict) -> Preset:
    key = entry["id"]
    if not isinstance(key, str) or not _ID.fullmatch(key) or key in ("custom", "follow"):
        raise ValueError("Invalid voice ID")
    names, language, text = entry["names"], entry["language"], entry["transcript"]
    if language not in LANGUAGES or not isinstance(text, str) or not text.strip() or len(text) > 4000:
        raise ValueError("Missing reference language or transcript")
    if not isinstance(names, dict) or any(not isinstance(names.get(k), str) or not names[k].strip() for k in LANGUAGES):
        raise ValueError("Missing localized voice name")
    if entry.get("allowRedistribution") is not True or entry.get("allowReferenceSynthesis") is not True:
        raise ValueError("Missing voice clearance")
    notice = root / (key + ".license.txt")
    _stamp(notice, 65_536)
    if not notice.read_text(encoding="utf-8").strip():
        raise ValueError("Missing voice notice")
    item = Preset(key, {k: names[k] for k in LANGUAGES}, language, text, root / (key + ".wav"), entry["sha256"], notice)
    item.sample()
    return item


def catalog(root: Path | None = None, *, strict: bool = False) -> Catalog:
    """Release builds reject bad assets. Runtime hides only unavailable entries."""
    root = root or ROOT
    manifest = root / "manifest.json"
    try:
        if root.is_symlink():
            raise ValueError("Invalid voice root")
        data = _manifest(manifest, _stamp(manifest, 256 * 1024))
    except (ValueError, OSError, RecursionError):
        if strict:
            raise
        return Catalog({}, {})
    entries = data["voices"]
    counts = Counter(x["id"] for x in entries if isinstance(x, dict) and isinstance(x.get("id"), str))
    voices = {}
    for entry in entries:
        try:
            if not isinstance(entry, dict) or counts[entry["id"]] != 1:
                raise ValueError("Invalid or duplicate voice")
            item = _preset(root, entry)
            voices[item.id] = item
        except (OSError, KeyError, ValueError, TypeError, EOFError, wave.Error):
            if strict:
                raise
    portraits = {k: v for k, v in data["portraits"].items() if k in PORTRAITS and isinstance(v, str) and v in voices}
    if strict and portraits != data["portraits"]:
        raise ValueError("Unknown voice recommendation")
    return Catalog(voices, portraits)


def release_files(root: Path = ROOT) -> list[Path]:
    result = [root / "manifest.json"]
    for preset in catalog(root, strict=True).voices.values():
        result.extend((preset.path, preset.notice))
    return result
