"""Shared, non-generating capability discovery for synthesis and voice leases."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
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
