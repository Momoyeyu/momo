"""Exclude restore from profile reads and mutations without blocking lease renewal."""

import asyncio
import threading


class DataMaintenance:
    def __init__(self, app):
        self.app = app
        self._lock = threading.Lock()
        self._active = 0
        self._maintenance = False
        self._importing = False
        self._readers = 0
        self._drained = threading.Event()
        self._drained.set()

    async def __call__(self, scope, receive, send):
        kind = scope["type"]
        operation = (scope.get("method"), scope.get("path"))
        # The receipt stream never reads profile data and may stay open indefinitely.
        if kind not in ("http", "websocket") or operation in {
            ("POST", "/api/meeting/heartbeat"),
            ("GET", "/api/phone/events"),
            ("GET", "/api/health"),
        }:
            return await self.app(scope, receive, send)
        importing = operation == ("POST", "/api/data/import")
        transfer = importing or operation in {
            ("GET", "/api/data/export"),
            ("POST", "/api/data/validate"),
        }
        reading = kind == "http" and not transfer and scope.get("method") in ("GET", "HEAD", "OPTIONS")
        with self._lock:
            conflict = (
                self._importing if reading else self._maintenance or (transfer and self._active > 0)
            )
            if not conflict:
                if transfer:
                    self._maintenance = True
                    self._importing = importing
                elif reading:
                    self._readers += 1
                    self._drained.clear()
                else:
                    self._active += 1
        if conflict:
            return await self._reject(kind, send)
        try:
            # Existing reads finish against the old profile. Once the swap starts
            # no request can see a candidate whose capabilities may still roll back.
            if (
                importing
                and not self._drained.is_set()
                and not await asyncio.to_thread(self._drained.wait, 5)
            ):
                return await self._reject(kind, send)
            await self.app(scope, receive, send)
        finally:
            with self._lock:
                if transfer:
                    self._maintenance = self._importing = False
                elif reading:
                    self._readers -= 1
                    if not self._readers:
                        self._drained.set()
                else:
                    self._active -= 1

    @staticmethod
    async def _reject(kind, send):
        if kind == "websocket":
            await send({"type": "websocket.close", "code": 1013})
            return
        await send(
            {
                "type": "http.response.start",
                "status": 409,
                "headers": [(b"content-type", b"application/json")],
            }
        )
        await send(
            {
                "type": "http.response.body",
                "body": b'{"detail":"Finish the active operation before transferring data"}',
            }
        )
