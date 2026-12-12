"""Private callbacks from the compatibility services to the owning application core."""

from __future__ import annotations

import threading
from collections.abc import Callable
from concurrent.futures import Future, TimeoutError
from itertools import count

_lock = threading.Lock()
_ids = count(1)
_send: Callable[[dict], None] | None = None
_pending: dict[int, Future] = {}
_native_process = False


def install(send: Callable[[dict], None], *, native=False) -> None:
    global _send, _native_process
    with _lock:
        if managed():
            raise RuntimeError("Core link already installed")
        _send = send
        _native_process = native


def managed() -> bool:
    """A lost desktop pipe cannot grant permission to use standalone storage."""
    return _native_process or _send is not None


def publish(topic: str, payload: dict) -> None:
    send = _send
    if send:
        send({"type": "event", "topic": topic, "payload": payload})


def call(method: str, payload: dict, *, timeout: float = 10) -> dict:
    with _lock:
        send = _send
        if not send:
            raise RuntimeError("Core link unavailable")
        request_id = next(_ids)
        result = _pending[request_id] = Future()
    try:
        send({"type": "call", "id": request_id, "method": method, "payload": payload})
        return result.result(timeout=timeout)
    except TimeoutError as exc:
        raise RuntimeError("Core request timed out") from exc
    finally:
        with _lock:
            _pending.pop(request_id, None)


def receive(frame: dict) -> None:
    """The dedicated pipe reader can complete a call even during synchronous startup."""
    with _lock:
        result = _pending.pop(frame["id"], None)
    if result is None:
        return
    if frame.get("ok") is True and isinstance(frame.get("result"), dict):
        result.set_result(frame["result"])
    else:
        result.set_exception(RuntimeError("Core command failed"))


def shutdown() -> None:
    global _send
    with _lock:
        _send = None
        waiting = list(_pending.values())
        _pending.clear()
    for result in waiting:
        result.set_exception(RuntimeError("Core link closed"))
