"""Native reads share the web domain services without loading a web router at Boot.

Only command names from the checked application catalog are dispatched. The
HTTP validator handles parameterized reads, mutations, uploads and streams.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from ..core.desktop_auth import DesktopAuth
from ..core.maintenance import DataMaintenance
from ..services import activities, checkpoint, intro, mods, onboarding, phone, resources
from ..services.coordinator import runtime


def _history():
    return checkpoint.history_page(limit=100, wait_for_names=True)


def _catalog():
    return {"mods": mods.listing()}


_READS: dict[str, Callable] = {
    "runtime.health": lambda: {"ok": True},
    "runtime.resources": resources.status,
    "session.snapshot": runtime.snapshot,
    "intro.snapshot": intro.status,
    "onboarding.snapshot": onboarding.status,
    "mods.list": _catalog,
    "extensions.activities": activities.snapshot,
}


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
    if not query:
        return _READS.get(command)
    return None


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
        if read is None:
            app = await self.router()
            return await app(scope, receive, send)
        result = await asyncio.to_thread(read)
        body = json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"cache-control", b"no-store"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})


def native_operations(compatibility: Callable):
    return DesktopAuth(DataMaintenance(NativeOperations(compatibility)))
