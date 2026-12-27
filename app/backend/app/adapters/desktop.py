"""Serve private commands and binary streams without opening a desktop network listener.

Existing ASGI handlers retain their validation, transaction barriers and stream
cleanup during the domain migration. Only the core can originate a request.
"""

from __future__ import annotations

import asyncio
import json
import os
import threading
from contextlib import suppress
from .pipe import CHUNK_SIZE, Pipe
from ..contracts.errors import HostError
from ..services.profile import running
from ..services.coordinator import runtime
from ..core import desktop_auth, runtime_link, worker_link


class Exchange:
    """One cancellable conversation, resource transfer, or microphone stream."""

    def __init__(self, pipe, header, data):
        self.pipe = pipe
        self.id = header["id"]
        self.incoming = asyncio.Queue(maxsize=64)
        self.credit = asyncio.Semaphore(4)
        self.mic = header["type"] == "mic"
        self.disconnected = False
        self.finished = False
        self.status = 200
        self.headers = {}
        self.scope = self._scope(header)
        if self.mic:
            self.incoming.put_nowait({"type": "websocket.connect"})
            self.incoming.put_nowait(
                {
                    "type": "websocket.receive",
                    "text": json.dumps(
                        {
                            "type": "authenticate",
                            "token": desktop_auth.token(),
                        }
                    ),
                }
            )
        elif not header.get("upload"):
            # Single-frame JSON may be validated before consuming the ASGI body.
            # Keep that body intact so non-standard input still follows HTTP validation.
            if data and header.get("content-type") == "application/json":
                self.scope["momo.inline"] = data
            self.incoming.put_nowait({"type": "http.request", "body": data, "more_body": False})

    def _scope(self, header):
        path = "/api/asr/stream" if self.mic else header["path"]
        headers = [(b"origin", b"momo://app"), (b"x-momo-token", desktop_auth.token().encode())]
        for name in ("content-type", "if-match"):
            if value := header.get(name):
                headers.append((name.encode(), value.encode("latin-1")))
        return {
            "type": "websocket" if self.mic else "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "scheme": "ws" if self.mic else "http",
            "http_version": "1.1",
            "path": path,
            "raw_path": path.encode(),
            "root_path": "",
            "method": header.get("method", "GET"),
            "momo.command": header.get("command"),
            "query_string": header.get("query", "").encode(),
            "headers": headers,
            "client": ("127.0.0.1", 0),
            "server": ("momo", 0),
            "state": {},
        }

    def receive_frame(self, frame, data):
        if self.disconnected or self.finished:
            return
        kind = frame["type"]
        if kind == "cancel":
            self.disconnect()
        elif kind == "pull":
            self.credit.release()
        elif self.incoming.full():
            self._fail(1013)
            self.disconnect()
        elif kind == "body" and not self.mic:
            self.incoming.put_nowait(
                {"type": "http.request", "body": data, "more_body": not frame["end"]}
            )
        elif kind == "pcm" and self.mic:
            self.incoming.put_nowait({"type": "websocket.receive", "bytes": data})
        elif kind == "finalize" and self.mic:
            self.incoming.put_nowait({"type": "websocket.receive", "text": '{"type":"finalize"}'})

    def _fail(self, code=1011):
        if self.disconnected or self.finished:
            return
        self.finished = True
        notification = {"type": "closed", "code": code} if self.mic else {"type": "failed"}
        self.pipe.send({"id": self.id, **notification})

    def disconnect(self):
        if self.disconnected:
            return
        self.disconnected = True
        self.credit.release()
        while not self.incoming.empty():
            self.incoming.get_nowait()
        self.incoming.put_nowait(
            {"type": "websocket.disconnect", "code": 1000} if self.mic else {"type": "http.disconnect"}
        )

    async def receive(self):
        if self.disconnected:
            return (
                {"type": "websocket.disconnect", "code": 1000}
                if self.mic
                else {"type": "http.disconnect"}
            )
        if not self.mic and self.incoming.empty() and self.uploading:
            self.pipe.send({"id": self.id, "type": "upload"})
        packet = await self.incoming.get()
        if packet["type"] == "http.request":
            self.uploading = packet["more_body"]
        return packet

    async def send(self, message):
        if self.disconnected:
            return
        kind = message["type"]
        if kind == "http.response.start":
            self.status = message["status"]
            self.headers = {
                key.decode(): value.decode("latin-1") for key, value in message.get("headers", ())
            }
        elif kind == "http.response.body":
            body = message.get("body", b"")
            for start in range(0, max(1, len(body)), CHUNK_SIZE):
                await self.credit.acquire()
                if self.disconnected:
                    return
                self.finished = not message.get("more_body") and start + CHUNK_SIZE >= len(body)
                chunk = {"id": self.id, "type": "response", "end": self.finished}
                if self.headers is not None:
                    chunk.update(status=self.status, headers=self.headers)
                    self.headers = None
                self.pipe.send(chunk, body[start : start + CHUNK_SIZE])
        elif kind == "websocket.send":
            self.pipe.send({"id": self.id, "type": "speech", "text": message.get("text", "")})
        elif kind == "websocket.close":
            self.finished = True
            self.pipe.send({"id": self.id, "type": "closed", "code": message.get("code", 1000)})

    async def run(self, application):
        if self.disconnected:
            return
        self.uploading = not self.mic and self.incoming.empty()
        try:
            await application(self.scope, self.receive, self.send)
        except Exception:
            # ASGI may have already returned a sanitized error response.
            # Never send raw provider errors or Python tracebacks over the port.
            self._fail()
        finally:
            # A producer returning without a terminal frame is also a failure.
            self._fail()


async def _hand_back(frame):
    from ..services.computer import computer

    # A failed native stop invalidates the grant and records stop_unconfirmed
    # in the native controller. Never dispatch another input or replay a stop.
    with suppress(HostError):
        await asyncio.to_thread(computer.hand_back, frame.get("leaseId"), frame.get("revision"))


async def serve(application, pipe: Pipe, *, disconnected=None):
    loop = asyncio.get_running_loop()
    stopping = asyncio.Event()
    pending = {}
    tasks = set()

    def route(frame, data):
        if stopping.is_set():
            return
        if frame["type"] == "stop":
            stopping.set()
            return
        if frame["type"] == "desktop.handoff":
            # Private core message, outside the renderer's request queue. A
            # native stop can wait on the same pipe, so never block its reader.
            task = loop.create_task(_hand_back(frame))
            tasks.add(task)
            task.add_done_callback(tasks.discard)
            return
        key = frame["id"]
        if frame["type"] in ("request", "mic"):
            if key in pending or len(pending) >= 256:
                pipe.send({"id": key, "type": "failed"})
                return
            exchange = pending[key] = Exchange(pipe, frame, data)
            task = loop.create_task(exchange.run(application))
            tasks.add(task)
            task.add_done_callback(tasks.discard)
            task.add_done_callback(lambda _: pending.pop(key, None))
        elif key in pending:
            pending[key].receive_frame(frame, data)

    def read():
        try:
            while True:
                frame, data, size = pipe.read()
                if frame["type"] == "worker":
                    worker_link.receive(frame, wire_size=size)
                elif frame["type"] == "result":
                    runtime_link.receive(frame)
                else:
                    loop.call_soon_threadsafe(route, frame, data)
        except (EOFError, OSError, ValueError, KeyError):
            worker_link.shutdown()
            runtime_link.shutdown()
            with suppress(RuntimeError):
                loop.call_soon_threadsafe(stopping.set)
            if disconnected:
                disconnected()

    runtime_link.install(pipe.send, native=True)
    worker_link.install(pipe.send)
    threading.Thread(target=read, name="momo-core-reader", daemon=True).start()
    try:
        async with running(runtime):
            from ..services import phone_events

            pipe.send(
                {
                    "type": "ready",
                    "pid": os.getpid(),
                    "nonce": os.environ["MOMO_DESKTOP_NONCE"],
                    "phone": phone_events.current(),
                }
            )
            await stopping.wait()
            for exchange in list(pending.values()):
                exchange.disconnect()
            if tasks:
                _, alive = await asyncio.wait(tasks, timeout=4)
                for task in alive:
                    task.cancel()
                await asyncio.gather(*alive, return_exceptions=True)
    finally:
        worker_link.shutdown()
        runtime_link.shutdown()
