"""Startup, desktop consent and meeting leases can run before the web router is ready.

Only command names from the checked application catalog are dispatched. The
HTTP adapter handles other mutations, complex reads, uploads and streams.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from functools import partial

from ..contracts.errors import HostError
from ..core.desktop_auth import DesktopAuth
from ..core.maintenance import DataMaintenance
from ..services import (
    activities, app_permissions, checkpoint, desktop_access, intro, meeting_lease, mods, onboarding, phone, resources,
)
from ..services.computer import computer
from ..services.coordinator import CoordinationError, runtime


def _history():
    return checkpoint.history_page(limit=100, wait_for_names=True)


_READS: dict[str, Callable] = {
    "runtime.health": lambda: {"ok": True},
    "runtime.resources": resources.status,
    "session.snapshot": runtime.snapshot,
    "intro.snapshot": intro.status,
    "onboarding.snapshot": onboarding.status,
    "mods.list": mods.installed_catalog,
    "extensions.activities": activities.snapshot,
}


def _renderer(scope):
    headers = dict(scope["headers"])
    return tuple(headers.get(key, b"").decode("latin-1") for key in (b"origin", b"x-momo-token"))


def _select(scope):
    if scope["type"] != "http" or scope["method"] != "GET":
        return None
    command = scope.get("momo.command")
    query = scope.get("query_string", b"")
    # The renderer's initial page needs no cursor parsing. Keep all other
    # query validation (including numeric bounds and optional fields) shared.
    if command == "conversation.history" and query in (b"", b"limit=100"):
        return _history
    if command == "phone.snapshot" and query in (b"", b"app=momo-qq"):
        return phone.snapshot
    if query:
        return None
    if command == "computer.status" and scope["path"] == "/api/computer/status":
        return computer.snapshot
    if command == "computer.access" and scope["path"] == "/api/computer/access":
        return partial(app_permissions.access_snapshot, *_renderer(scope))
    if command == "computer.permissions" and scope["path"] == "/api/computer/access/system":
        return partial(app_permissions.system_snapshot, *_renderer(scope), runtime.host)
    return _READS.get(command)


async def _reply(send, result, status=200):
    body = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [
                (b"content-type", b"application/json"),
                (b"cache-control", b"no-store"),
            ],
        }
    )
    await send({"type": "http.response.body", "body": body})


# Use the original method and path as well as the command so the profile
# maintenance rules cannot differ from HTTP. Do not schedule other calls here.
_LEASES = {
    ("POST", "session.enter", "/api/meeting/enter"): meeting_lease.enter,
    ("POST", "session.heartbeat", "/api/meeting/heartbeat"): meeting_lease.heartbeat,
    ("POST", "session.leave", "/api/meeting/leave"): meeting_lease.leave,
}
_CONSENT = ("PUT", "computer.consent", "/api/computer/access/consent")


def _startup_result(scope, key, data):
    # Validate in the worker thread. The title needs no schema imports.
    from ..contracts.startup import Consent, LeaseIn

    if key == _CONSENT:
        origin, credential = _renderer(scope)
        model = Consent
        execute = partial(desktop_access.update_consent, origin=origin, credential=credential)
    else:
        model = LeaseIn
        execute = partial(_LEASES[key], runtime)
    try:
        body = model.model_validate(json.loads(data))
    except (ValueError, RecursionError):
        # Only invalid input can fall back to HTTP validation. Never retry a write.
        return None
    try:
        return execute(body), 200
    except app_permissions.DesktopPermissionError:
        return {"detail": "Local desktop required"}, 403
    except CoordinationError as error:
        return {"detail": str(error)}, 409


class NativeOperations:
    """One lazy handler table shared by all documents in this application."""

    def __init__(self, compatibility: Callable):
        self._compatibility = compatibility
        self._router = None
        self._loading = None

    async def router(self):
        if self._router is None:
            if self._loading is None:
                self._loading = asyncio.create_task(asyncio.to_thread(self._compatibility))
            try:
                self._router = await asyncio.shield(self._loading)
            except Exception:
                self._loading = None
                raise
        return self._router

    async def __call__(self, scope, receive, send):
        read = _select(scope)
        if read is not None:
            try:
                result = await asyncio.to_thread(read)
            except app_permissions.DesktopPermissionError:
                return await _reply(send, {"detail": "Local desktop required"}, 403)
            except HostError:
                if scope.get("momo.command") != "computer.permissions":
                    raise
                return await _reply(send, {"detail": "Application permission status unavailable"}, 409)
            return await _reply(send, result)

        data = scope.pop("momo.inline", None)
        if data and not scope.get("query_string"):
            key = scope["method"], scope.get("momo.command"), scope["path"]
            if key == _CONSENT or key in _LEASES:
                reply = await asyncio.to_thread(_startup_result, scope, key, data)
                if reply is not None:
                    return await _reply(send, *reply)

        app = await self.router()
        return await app(scope, receive, send)


def native_operations(compatibility: Callable):
    return DesktopAuth(DataMaintenance(NativeOperations(compatibility)))
