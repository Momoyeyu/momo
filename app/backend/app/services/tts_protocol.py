"""Shared, non-generating capability discovery for synthesis and voice leases."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import stat
from collections.abc import Callable
import re
from dataclasses import dataclass, field
from pathlib import Path
from weakref import WeakKeyDictionary

import httpx

PROTOCOL = "momo-tts/v1"
SPEECH_SECONDS = 120
PROBE_SECONDS = 3


class TtsError(RuntimeError):
    """A configuration or provider error safe for the speech API."""


_PROVIDER_ERRORS = {
    "unauthorized", "invalid_request", "invalid_reference", "reference_duration",
    "reference_missing", "reference_too_large", "engine_unavailable", "busy", "timeout",
    "cancelled", "duplicate_request", "synthesis_failed", "unsupported_language",
}


def provider_error(response: httpx.Response) -> TtsError:
    # Provider messages can contain voice paths, input, credentials or tracebacks.
    # Only pass the known code to the game's localized tip.
    error = json_object(response).get("error")
    code = error.get("code") if isinstance(error, dict) else None
    if not isinstance(code, str) or code not in _PROVIDER_ERRORS:
        code = {401: "unauthorized", 403: "unauthorized", 429: "busy", 504: "timeout"}.get(
            response.status_code, "synthesis_failed",
        )
    return TtsError("speech." + code)


@dataclass(frozen=True)
class Reference:
    """One local selection for both transports, captured before connecting to a provider."""

    path: Path = field(repr=False)
    transcript: str = field(repr=False)
    language: str = "auto"
    digest: str | None = field(default=None, repr=False)
    current: Callable[[], bool] | None = field(default=None, compare=False, repr=False)
    _stamp: tuple = field(init=False, repr=False)

    def __post_init__(self):
        # Pin the file before the first await, including for legacy saves without a digest.
        object.__setattr__(self, "_stamp", self._file_identity())

    def _file_identity(self, fd: int | None = None) -> tuple:
        try:
            info = self.path.lstat() if fd is None else os.fstat(fd)
        except OSError as error:
            raise TtsError("speech.reference_missing") from error
        if not stat.S_ISREG(info.st_mode):
            raise TtsError("speech.reference_missing")
        return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns

    def validate(self) -> None:
        if self._file_identity() != self._stamp:
            raise TtsError("speech.reference_missing")
        if self.current and not self.current():
            raise TtsError("speech.cancelled")

    def identity(self) -> tuple:
        self.validate()
        return self.path, self._stamp, self.transcript, self.language, self.digest

    async def encoded(self) -> str:
        def read():
            with self.path.open("rb") as stream:
                if self._file_identity(stream.fileno()) != self._stamp:
                    raise TtsError("speech.reference_missing")
                data = stream.read()
                if self._file_identity(stream.fileno()) != self._stamp:
                    raise TtsError("speech.reference_missing")
            if self.digest is not None and hashlib.sha256(data).hexdigest() != self.digest:
                raise TtsError("speech.reference_missing")
            return base64.b64encode(data).decode("ascii")

        self.validate()
        try:
            result = await asyncio.to_thread(read)
        except OSError as error:
            raise TtsError("speech.reference_missing") from error
        self.validate()
        return result

    def prompt_language(self, speech_language: str) -> str:
        """Older GPT endpoints have no auto mode for a cross-language prompt."""
        if self.language != "auto" or not self.transcript:
            return self.language if self.language != "auto" else speech_language
        if re.search(r"[ぁ-ヿ]", self.transcript):
            return "ja"
        if re.search(r"[㐀-鿿]", self.transcript):
            return "zh"
        return "en" if re.search("[a-zA-Z]", self.transcript) else speech_language


@dataclass(frozen=True)
class Endpoint:
    engine: str
    base: str
    authorization: str | None = field(default=None, repr=False)

    @property
    def headers(self) -> dict[str, str]:
        return {"Authorization": self.authorization} if self.authorization else {}


@dataclass(frozen=True)
class Capabilities:
    ready: bool
    resident: bool


@dataclass
class Connection:
    """Per-provider state, scoped to the backend event loop. Never persisted."""
    probe_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    reference_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    capabilities: Capabilities | None = None  # None means legacy after a successful probe.
    expires: float = 0
    probe_error: str = ""
    registration: Registration | None = None
    speech_started: float = 0
    warming: asyncio.Task | None = None


@dataclass(frozen=True)
class Registration:
    signature: tuple = field(repr=False)
    identifier: str = field(repr=False)


_connections: WeakKeyDictionary = WeakKeyDictionary()


def connection(endpoint: Endpoint) -> Connection:
    providers = _connections.setdefault(asyncio.get_running_loop(), {})
    if endpoint not in providers:
        if len(providers) >= 8:
            del providers[next(iter(providers))]
        providers[endpoint] = Connection()
    return providers[endpoint]


def clear_connections() -> None:
    """Forget registration handles, prompt text and credentials at profile shutdown."""
    _connections.pop(asyncio.get_running_loop(), None)


def sample_rate(rate: int) -> int:
    if not 8_000 <= rate <= 96_000:
        raise TtsError("Unsupported speech sample rate")
    return rate


def json_object(response: httpx.Response) -> dict:
    try:
        value = response.json()
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


async def _probe(client: httpx.AsyncClient, endpoint: Endpoint) -> Capabilities | None:
    try:
        async with asyncio.timeout(PROBE_SECONDS):
            response = await client.get(endpoint.base + "/v1/capabilities", headers=endpoint.headers)
    except (httpx.TimeoutException, TimeoutError) as error:
        raise TtsError("speech.timeout") from error
    except (httpx.HTTPError, httpx.InvalidURL, ValueError) as error:
        raise TtsError("TTS 连接失败") from error
    if response.status_code in (404, 405):
        return None
    if not response.is_success:
        raise provider_error(response)
    data = json_object(response)
    if data.get("protocol") != PROTOCOL:
        return None
    if data.get("engine") != ("index" if endpoint.engine == "index-tts" else "gpt"):
        raise TtsError("speech.engine_mismatch")
    return Capabilities(data.get("ready") is True, data.get("resident") is True)


async def discover(
    client: httpx.AsyncClient, endpoint: Endpoint, *, refresh: bool = False,
) -> Capabilities | None:
    """Only an absent protocol selects legacy. Share a failed probe across queued lines."""
    state = connection(endpoint)
    clock = asyncio.get_running_loop().time
    async with state.probe_lock:
        if not refresh and clock() < state.expires:
            if state.probe_error:
                raise TtsError(state.probe_error)
            return state.capabilities
        try:
            state.capabilities = await _probe(client, endpoint)
        except TtsError as error:
            # A failed probe must never reuse a stale legacy routing decision.
            state.probe_error = str(error)
            state.expires = clock() + PROBE_SECONDS
            raise
        state.expires = clock() + 60
        state.probe_error = ""
        return state.capabilities
