"""A cached native login may reconnect the pinned account, never open a QR or change grants."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
import threading
import time

from ..core.plugin_host import HostError, PluginHost
from .run_context import CoordinationError
from .social import _public_qq_runtime_status


@dataclass(frozen=True)
class HostLifetime:
    core_id: str
    host: PluginHost
    host_instance: str
    closed: threading.Event


@dataclass(frozen=True)
class LoginAttempt:
    owner: HostLifetime
    binding: dict
    deadline: float
    poll_seconds: float

    def remaining(self) -> float:
        return max(0, self.deadline - time.monotonic())

    def _request(self, current: Callable[[], bool], method="status", params=None) -> dict:
        # A delayed host response does not mean login has failed. Retry only
        # read-only snapshots, with the original owner and deadline.
        while current() and self.remaining():
            try:
                raw = self.owner.host.request(
                    "qq.runtime." + method,
                    params or {"restoreDetail": True},
                    timeout=min(3, self.remaining()),
                )
                break
            except HostError as error:
                if method != "status" or str(error) != "Plugin host timed out":
                    raise
                if self.owner.closed.wait(min(self.poll_seconds, self.remaining())):
                    raise CoordinationError("QQ restoration was withdrawn") from None
        else:
            raise CoordinationError("QQ restoration was withdrawn")
        if not current():
            raise CoordinationError("QQ restoration was withdrawn")
        revision = raw.get("loginRevision")
        if type(revision) is not int or revision < 0:
            raise CoordinationError("QQ restoration status is unavailable")
        return {**_public_qq_runtime_status(raw), "loginRevision": revision}

    def _connect(self, current: Callable[[], bool]) -> dict | None:
        status = self._request(current)
        if status["connected"]:
            return status
        if status["running"] or not status["executorQuiescent"]:
            return None  # Preserve any login the player started independently.
        revision = status["loginRevision"]
        try:
            status = self._request(
                current,
                "restore",
                {
                    "ownerAction": True,
                    "expectedSelfId": self.binding["expectedSelfId"],
                    "expectedAttemptId": status["attemptId"],
                    "expectedLoginRevision": revision,
                },
            )
        except HostError as error:
            if str(error) != "Plugin host timed out":
                raise
            # The request may still be executing. Never repeat the login.
            status = self._request(current)
        return status if status["loginRevision"] == revision + 1 else None

    def verified(self, current: Callable[[], bool]) -> bool:
        status = self._connect(current)
        if not status or not status["attemptId"]:
            return False
        attempt = status["attemptId"], status["loginRevision"]
        while current() and (status["attemptId"], status["loginRevision"]) == attempt:
            if status["connected"]:
                expected = self.binding["expectedSelfId"]
                if status["actualSelfId"] != expected:
                    return False
                fresh = self._request(current)
                return (
                    fresh["connected"]
                    and fresh["actualSelfId"] == expected
                    and (fresh["attemptId"], fresh["loginRevision"]) == attempt
                )
            if status["status"] not in {"preparing", "connecting", "verifying"}:
                return False
            if self.owner.closed.wait(min(self.poll_seconds, self.remaining())):
                return False
            status = self._request(current)
        return False
