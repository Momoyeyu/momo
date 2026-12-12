"""Content-free change notifications for the phone and the active meeting."""

from __future__ import annotations

import asyncio
from threading import Lock
from typing import Literal
from uuid import uuid4

from ..core import runtime_link

ChangeKind = Literal["message", "conversation", "typing", "delivery", "account", "activity", "attention", "reset"]
_lock = Lock()
_latest = {"streamId": uuid4().hex, "revision": 0, "kind": "reset"}
_waiters: set[asyncio.Future] = set()


def current() -> dict:
    """Replaying the cursor at subscription closes the read/subscribe race."""
    with _lock:
        return {**_latest, "kind": "reset"}


def version() -> dict:
    with _lock:
        return {"streamId": _latest["streamId"], "revision": _latest["revision"]}


def _wake(waiter: asyncio.Future) -> None:
    if not waiter.done():
        waiter.set_result(None)


def changed(kind: ChangeKind) -> None:
    """Publish after commit. A slow subscriber needs only the most recent invalidation."""
    with _lock:
        _latest["revision"] += 1
        _latest["kind"] = kind
        change = dict(_latest)
        waiting = tuple(_waiters)
        _waiters.clear()
    for waiter in waiting:
        try:
            waiter.get_loop().call_soon_threadsafe(_wake, waiter)
        except RuntimeError:
            pass  # The web adapter closed while its final request was being cancelled.
    try:
        runtime_link.publish("phone.changed", change)
    except (OSError, RuntimeError):
        # Delivery cannot undo a committed message. The lease heartbeat carries the cursor.
        pass


async def next_change(revision: int) -> dict:
    """Wait without holding an HTTP worker thread or buffering private data."""
    with _lock:
        if _latest["revision"] != revision:
            return dict(_latest)
        waiter = asyncio.get_running_loop().create_future()
        _waiters.add(waiter)
    try:
        await waiter
        with _lock:
            return dict(_latest)
    finally:
        with _lock:
            _waiters.discard(waiter)
