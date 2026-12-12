"""Bridge a synchronous turn to the application's FIFO.

Only a ticket grants position. The SQLite inbox owns message bodies and
deduplication. A renderer connection is never allowed to mint tickets.
"""

from __future__ import annotations

from itertools import count
from typing import Protocol

from ..core import runtime_link
from ..core.time import chat_opened_clock
from .run_context import CoordinationError


class TurnQueue(Protocol):
    head: int | None

    def enqueue(self, run: str, source: str) -> int: ...
    def release(self, run: str, ticket: int) -> None: ...
    def activate(self, lease: str, restore: bool) -> None: ...
    def opening_clock(self, lease: str, consume: bool) -> str | None: ...


def _rejected(reason: str):
    if reason == "full":
        raise CoordinationError("Too many pending conversations; please retry later")
    raise CoordinationError("Conversation is already queued")


class ApplicationQueue:
    """Called under the coordinator condition. Only the core mutates the queue."""

    def __init__(self, session: str):
        self.session = session
        self.head = self._call("open")["head"]

    def _call(self, operation, **payload):
        try:
            return runtime_link.call("session." + operation, {"session": self.session, **payload})
        except RuntimeError as error:
            raise CoordinationError("Session manager unavailable") from error

    def enqueue(self, run, source):
        state = self._call("enqueue", run=run, source=source)
        if "rejected" in state:
            _rejected(state["rejected"])
        self.head = state["head"]
        return state["ticket"]

    def release(self, run, ticket):
        self.head = self._call("release", run=run, ticket=ticket)["head"]

    def activate(self, lease, restore):
        self._call(
            "activate", lease=lease, restore=restore, clock="" if restore else chat_opened_clock()
        )

    def opening_clock(self, lease, consume):
        return self._call("clock", lease=lease, consume=consume)["clock"]


class WebQueue:
    """The standalone web service has no Electron utility process."""

    def __init__(self):
        self._sequence = count(1)
        self._runs: dict[int, str] = {}
        self._opening = None

    @property
    def head(self):
        return next(iter(self._runs), None)

    def enqueue(self, run, source):
        if len(self._runs) >= 32:
            _rejected("full")
        if run in self._runs.values():
            _rejected("duplicate")
        ticket = next(self._sequence)
        self._runs[ticket] = run
        return ticket

    def release(self, run, ticket):
        if self._runs.get(ticket) != run:
            raise CoordinationError("Stale run ticket")
        del self._runs[ticket]

    def activate(self, lease, restore):
        if not restore:
            self._opening = chat_opened_clock()

    def opening_clock(self, lease, consume):
        clock = self._opening
        if consume:
            self._opening = None
        return clock


def open_queue(session: str) -> TurnQueue:
    return ApplicationQueue(session) if runtime_link.connected() else WebQueue()
