"""The session capabilities needed by plugin services, bound at composition."""

from __future__ import annotations

from collections.abc import Callable, Iterable
from sqlite3 import Row
from threading import Event
from typing import Protocol

from ..core.plugin_host import PluginHost
from .run_context import CoordinationError


class SessionOwner(Protocol):
    started: bool
    closed: Event
    host: PluginHost | None
    mode: str

    @property
    def im(self): ...

    def refresh_social_plugins(self) -> dict: ...
    def _unresolved_commands(self) -> Iterable[Row]: ...
    def social_action(self, action: str, arguments: dict) -> dict: ...


class PluginSession:
    """Resolving the owner does not start it or grant a plugin a lease."""

    def __init__(self):
        self._resolve: Callable[[], SessionOwner] | None = None

    def bind(self, resolve: Callable[[], SessionOwner]) -> None:
        self._resolve = resolve

    def _owner(self) -> SessionOwner:
        if self._resolve is None:
            raise CoordinationError("Plugin session is unavailable")
        return self._resolve()

    @property
    def host(self) -> PluginHost | None:
        return self._owner().host if self._resolve else None

    @property
    def started(self) -> bool:
        return self._resolve is not None and self._owner().started

    @property
    def closed(self) -> Event:
        return self._owner().closed

    @property
    def mode(self) -> str:
        return self._owner().mode

    def im_status(self, account):
        return self._owner().im.status(account) if self._resolve else {}

    def refresh_social_plugins(self) -> None:
        if self.started:
            self._owner().refresh_social_plugins()

    def unresolved_commands(self) -> Iterable[Row]:
        return self._owner()._unresolved_commands() if self.started else ()

    def social_action(self, action: str, arguments: dict) -> dict:
        return self._owner().social_action(action, arguments)


runtime = PluginSession()
