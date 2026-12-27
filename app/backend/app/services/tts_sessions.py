"""Keep the selected voice warm for the desktop process or an active web meeting."""

from __future__ import annotations

import asyncio
import os
import uuid
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, field
from typing import Callable
from urllib.parse import urlsplit

import httpx

from ..core import desktop_auth, runtime_link
from . import tts, tts_legacy, tts_v1
from .tts_protocol import Endpoint, TtsError, clear_connections, connection, discover, json_object
from .coordinator import runtime

_RENEW_SECONDS = 10
_CHECK_SECONDS = .5
_REQUEST_SECONDS = 2
_WARMUP_GRACE = 2


@dataclass(frozen=True)
class Target:
    owner_id: str
    engine: str
    base_url: str
    authorization: str | None = field(repr=False)


def _target() -> Target | None:
    # The web dev proxy also uses a capability token, but has no desktop lifetime.
    native = desktop_auth.token() and not os.environ.get("MOMO_WEB_ORIGIN")
    owner_id = "desktop" if native else runtime.active_meeting_id()
    if owner_id is None:
        return None
    try:
        config = tts._cfg()
        base_url, headers = tts.endpoint(config)
        address = urlsplit(base_url)
        if (
            address.scheme not in ("http", "https")
            or not address.hostname
            or address.username is not None
            or address.query
            or address.fragment
            or not tts.reference(config)
        ):
            return None
    except (AttributeError, TypeError, ValueError, OSError, TtsError):
        return None
    return Target(owner_id, tts.engine(config), base_url, headers.get("Authorization"))


@dataclass
class _Lease:
    target: Target
    session_id: str = field(default_factory=lambda: str(uuid.uuid4()))
    path: str = ""
    resident: bool | None = None
    first_renewal: bool = True
    unsupported: bool = False
    warmup: asyncio.Task | None = None

    @property
    def endpoint(self) -> Endpoint:
        return Endpoint(self.target.engine, self.target.base_url, self.target.authorization)

    async def _request(self, client: httpx.AsyncClient, method: str) -> httpx.Response | None:
        try:
            async with asyncio.timeout(_REQUEST_SECONDS):
                return await client.request(method, self.endpoint.base + self.path, headers=self.endpoint.headers)
        except (httpx.HTTPError, httpx.InvalidURL, TimeoutError, ValueError):
            return None  # Upstream session TTL also covers a lost connection.

    async def renew(self, client: httpx.AsyncClient, selected: Callable[[], Target | None]):
        if not self.path:
            try:
                caps = await discover(client, self.endpoint, refresh=True)
            except (httpx.HTTPError, httpx.InvalidURL, TtsError, TimeoutError, ValueError):
                return
            adapter = tts_v1 if caps else tts_legacy
            self.path = adapter.session_path(self.session_id)
            self.resident = caps.resident if caps else None

        response = await self._request(client, "PUT")
        if response is None:
            return
        if response.status_code in (404, 405):
            self.unsupported = True
            return
        if not response.is_success or self.resident is None:
            return

        # A cold first lease, or a warm → cold transition after a service
        # restart, qualifies once. Repeated cold heartbeats never retry a load.
        previous = self.resident
        reported = json_object(response).get("resident")
        if isinstance(reported, bool):
            self.resident = reported
        if not self.resident and (self.first_renewal or previous):
            if not self.warmup or self.warmup.done():
                self.warmup = asyncio.create_task(self._warm_if_idle(client, selected))
        self.first_renewal = False

    async def _warm_if_idle(self, client: httpx.AsyncClient, selected: Callable[[], Target | None]):
        # The renderer normally primes the selected voice with actual speech.
        # Check identity after the grace period, even for a silent web expiry.
        since = asyncio.get_running_loop().time() - _WARMUP_GRACE
        await asyncio.sleep(_WARMUP_GRACE)
        if await asyncio.to_thread(selected) != self.target or self.resident:
            return
        state = connection(self.endpoint)
        if state.speech_started >= since:
            return
        try:
            state.warming = asyncio.current_task()
            await tts_v1.warmup(client, self.endpoint, self.session_id)
        except (httpx.HTTPError, httpx.InvalidURL, TtsError, TimeoutError):
            pass  # A real utterance can also start the worker.
        finally:
            state.warming = None

    async def release(self, client: httpx.AsyncClient):
        if self.warmup:
            self.warmup.cancel()
            await asyncio.gather(self.warmup, return_exceptions=True)
        if self.path and not self.unsupported:
            await self._request(client, "DELETE")


class VoiceSessions:
    def __init__(self, selected: Callable[[], Target | None]):
        self._selected = selected
        self._notify: Callable[[], None] | None = None

    def wake(self) -> None:
        """Notify from a sync request handler without waiting on the upstream."""
        notify = self._notify
        if notify is not None:
            try:
                notify()
            except RuntimeError:
                # The request may have overlapped shutdown.
                pass

    @asynccontextmanager
    async def running(self, *, transport: httpx.AsyncBaseTransport | None = None):
        loop = asyncio.get_running_loop()
        wake = asyncio.Event()
        stopping = asyncio.Event()
        self._notify = lambda: loop.call_soon_threadsafe(wake.set)
        async with AsyncExitStack() as stack:
            task = asyncio.create_task(
                self._run(stack, transport, wake, stopping), name="momo-tts-sessions"
            )
            try:
                yield
            finally:
                self._notify = None
                stopping.set()
                wake.set()
                try:
                    await task
                finally:
                    clear_connections()

    async def _run(self, stack: AsyncExitStack, transport, wake: asyncio.Event, stopping: asyncio.Event) -> None:
        # The installed app receives settings commits directly. A standalone
        # server also needs to notice hand edits to its YAML and lost leases.
        native = runtime_link.managed()
        client = None
        lease = None
        next_renewal = 0.0
        clock = asyncio.get_running_loop().time
        try:
            while not stopping.is_set():
                wake.clear()
                selected = await asyncio.to_thread(self._selected)
                if stopping.is_set():
                    break
                if selected != (lease.target if lease else None):
                    if lease:
                        await lease.release(client)
                    lease = _Lease(selected) if selected else None
                    next_renewal = 0.0
                if lease and not lease.unsupported and not stopping.is_set() and clock() >= next_renewal:
                    if client is None:
                        client = await stack.enter_async_context(httpx.AsyncClient(trust_env=False, transport=transport))
                    await lease.renew(client, self._selected)
                    next_renewal = clock() + _RENEW_SECONDS
                if not stopping.is_set():
                    deadline = _CHECK_SECONDS
                    if native:
                        deadline = None if lease is None or lease.unsupported else max(0, next_renewal - clock())
                    try:
                        await asyncio.wait_for(wake.wait(), timeout=deadline)
                    except TimeoutError:
                        pass
        finally:
            if lease and client:
                await lease.release(client)


sessions = VoiceSessions(_target)
