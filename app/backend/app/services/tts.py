"""Voice configuration, local references and the cancellable PCM client facade."""
from __future__ import annotations

import asyncio
import hashlib
import os
import tempfile
from collections.abc import Callable
from contextlib import aclosing
from pathlib import Path

import httpx

from ..core import db, state
from ..core.state import DATA_DIR
from . import tts_legacy, tts_v1, voice_catalog
from .prompt import conversation_lang
from .tts_readings import gateway_line
from .tts_text import spoken_text
from .tts_protocol import PROBE_SECONDS, SPEECH_SECONDS, Endpoint, Reference, TtsError, discover

#: The player owns one import slot. Shipped voices never enter this directory.
REF_DIR = DATA_DIR / "tts"
REF_STEM = "ref"
MAX_REF_BYTES = 10 * 1024 * 1024
REF_EXTS = {".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac"}


def _cfg() -> dict:
    """Resolve follow mode only for this request. Never persist the derived ID."""
    cfg, portrait = state.voice_settings()
    return _resolve(cfg, portrait)


def _resolve(cfg: dict, portrait: str) -> dict:
    if voice_catalog.choice(cfg) == "follow":
        return {**cfg, "voiceChoice": voice_catalog.catalog().portraits.get(portrait, "follow")}
    return cfg


def _selection() -> tuple[dict, dict]:
    cfg, portrait = state.voice_settings()
    mode = voice_catalog.choice(cfg)
    expected = {"engine": engine(cfg), "choice": mode}
    if mode == "follow":
        expected["portrait"] = portrait
    resolved = _resolve(cfg, portrait)
    if mode == "custom":
        if cfg.get("referenceVersion"):
            expected["referenceVersion"] = cfg["referenceVersion"]
    else:
        expected["preset"] = voice_catalog.choice(resolved)
    return resolved, expected


def ref_path(cfg: dict) -> Path | None:
    """Only an explicit custom selection can read the player's import slot."""
    name = str(cfg.get("voice") or "").strip()
    if not name:
        return None
    p = REF_DIR / Path(name.replace("\\", "/")).name
    return p if p.is_file() and not p.is_symlink() else None


def reference(cfg: dict, current: Callable[[], bool] | None = None) -> Reference | None:
    choice = voice_catalog.choice(cfg)
    include_text = engine(cfg) == "gpt-sovits"
    if choice == "custom":
        path = ref_path(cfg)
        prompt = (cfg.get("prompt") or "") if include_text else ""
        return Reference(path, prompt, digest=cfg.get("referenceVersion"), current=current) if path else None
    preset = voice_catalog.catalog().voices.get(choice)
    if preset:
        return Reference(preset.path, preset.transcript if include_text else "", preset.language, preset.digest, current)
    return None


def save_ref(filename: str, data: bytes, *, expected_revision: int | None = None) -> dict:
    """保存参考音频（覆盖旧文件）并写入 state；返回元信息。"""
    ext = Path(filename or "").suffix.lower()
    if ext not in REF_EXTS:
        raise TtsError(f"不支持的音频格式：{ext or '未知'}（支持 wav/mp3/m4a/flac/ogg/aac）")
    if not data:
        raise TtsError("文件为空")
    if len(data) > MAX_REF_BYTES:
        raise TtsError(f"文件过大（上限 {MAX_REF_BYTES // (1024 * 1024)}MB）")

    # The selected provider validates duration and decoding, including formats
    # unavailable in the desktop package. Keep only the local file constraints.
    name = Path(filename.replace("\\", "/")).name.strip() or f"{REF_STEM}{ext}"
    version = hashlib.sha256(data).hexdigest()
    with db._lock, state.configuration_lock:
        if expected_revision is not None and state.revision() != expected_revision:
            raise state.RevisionConflict("Settings changed")
        _replace_reference(name, data, version)
    return {"name": name, "size": len(data), "referenceVersion": version}


def _replace_reference(name: str, data: bytes, version: str) -> None:
    """Keep the old reference available until the corresponding settings patch commits."""
    REF_DIR.mkdir(parents=True, exist_ok=True)
    target = REF_DIR / name
    with tempfile.TemporaryDirectory(dir=REF_DIR, prefix=".upload-") as temporary:
        staged = Path(temporary) / "incoming"
        prior = Path(temporary) / "prior"
        staged.write_bytes(data)
        if target.is_file() or target.is_symlink():
            os.replace(target, prior)
        try:
            os.replace(staged, target)
            cfg = state.section("tts")
            cfg.update(voice=name, referenceVersion=version)
            # Import writes the player's slot. Only the picker selects a voice.
            # Older saves infer custom whenever a recording is present.
            state.patch_state({"tts": cfg})
        except BaseException:
            if prior.exists() or prior.is_symlink():
                os.replace(prior, target)
            elif not staged.exists():
                target.unlink(missing_ok=True)
            raise
    for old in REF_DIR.iterdir():
        if old.name != name and old.is_file() and old.suffix.lower() in REF_EXTS:
            try:
                old.unlink()
            except OSError:
                pass


def engine(cfg: dict) -> str:
    return "index-tts" if cfg.get("engine") == "index-tts" else "gpt-sovits"


def endpoint(cfg: dict) -> tuple[str, dict[str, str]]:
    if engine(cfg) == "index-tts":
        url, key = cfg.get("indexUrl"), cfg.get("indexKey")
    else:
        url, key = cfg.get("url"), cfg.get("key")
    return (url or "").strip().rstrip("/"), {"Authorization": f"Bearer {key}"} if key else {}


def provider(cfg: dict) -> Endpoint:
    base, headers = endpoint(cfg)
    return Endpoint(engine(cfg), base, headers.get("Authorization"))


async def _stream(
    target: Endpoint, ref: Reference, script: str, spoken: str, language: str,
    intent: dict | None, pronunciations: dict | None,
):
    deadline = asyncio.get_running_loop().time() + SPEECH_SECONDS
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(SPEECH_SECONDS, connect=5), trust_env=False) as client:
            if await discover(client, target) is None:
                source = tts_legacy.stream(client, target, spoken, language, ref)
            else:
                text, pronunciations = gateway_line(script, spoken, language, pronunciations)
                source = tts_v1.stream(client, target, text, language, ref, intent, pronunciations)
            async with aclosing(source):
                while True:
                    # Each await shares the same wall clock budget. Never hold
                    # a timeout context across a yield to the ASGI consumer.
                    async with asyncio.timeout_at(deadline):
                        part = await anext(source, None)
                    if part is None:
                        break
                    yield part
    except (httpx.TimeoutException, TimeoutError) as error:
        raise TtsError("speech.timeout") from error
    except (httpx.HTTPError, httpx.InvalidURL, OSError, ValueError) as error:
        raise TtsError("TTS 连接失败") from error


async def synthesize(
    text: str, lang: str | None = None, *, intent: dict | None = None,
    pronunciations: dict | None = None, expected_revision: int | None = None,
    expected_voice: dict | None = None,
):
    """Return the source rate and PCM stream, or None for a silent caption."""
    language = lang or conversation_lang()
    spoken = spoken_text(text, language)
    if not spoken:
        return None
    with state.configuration_lock:
        if expected_revision is not None and state.revision() != expected_revision:
            raise state.RevisionConflict("Settings changed")
        if expected_voice is not None:
            cfg, selection = _selection()
            if selection != expected_voice:
                raise state.RevisionConflict("Voice changed")
        else:
            cfg = _cfg()
        target = provider(cfg)
        if not target.base:
            raise TtsError("TTS 未配置")
        # Re-check the effective source after provider discovery, warmup and any
        # reference-missing retry. Never carry a new clip to an old endpoint.
        def still_selected() -> bool:
            if expected_voice is None:
                return _cfg() == cfg
            now, choice = _selection()
            return choice == expected_voice and now == cfg

        cfg = dict(cfg)
        ref = reference(cfg, still_selected)
    if ref is None:
        raise TtsError("未上传参考音频" if voice_catalog.choice(cfg) == "custom" else "speech.reference_missing")
    source = _stream(target, ref, text, spoken, language, intent, pronunciations)
    try:
        rate = await anext(source)
        # Discovery and synthesis can both outlive a reference change.
        ref.validate()
    except BaseException:
        await source.aclose()
        raise
    return rate, source


async def status() -> dict:
    """设置页「测试」用：配置齐不齐 + 上游可达。"""
    cfg = _cfg()
    target = provider(cfg)
    base = target.base
    ref = reference(cfg)
    out = {
        "engine": engine(cfg),
        "configured": bool(base and ref),
        "url": base,
        "reachable": False,
        "hasRef": ref is not None,
        "refName": ref.path.name if ref else "",
        "refSize": ref.path.stat().st_size if ref else 0,
        "detail": "",
    }
    if not base:
        out["detail"] = "未配置服务地址"
        return out
    if ref is None:
        out["detail"] = "未上传参考音频" if voice_catalog.choice(cfg) == "custom" else "speech.reference_missing"
        return out
    try:
        async with httpx.AsyncClient(timeout=PROBE_SECONDS, trust_env=False) as client:
            caps = await discover(client, target, refresh=True)
            if caps is None:
                out["reachable"], out["detail"] = await tts_legacy.readiness(client, target)
            else:
                out["resident"] = caps.resident
                out["reachable"] = caps.ready
                out["detail"] = "ready" if caps.ready else "Not ready"
    except (httpx.HTTPError, httpx.InvalidURL, TimeoutError, TtsError) as error:
        out["detail"] = f"连接失败：{type(error).__name__}"
    return out
