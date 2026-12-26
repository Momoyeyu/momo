"""QQ background work belongs to one installed host and one active game profile."""

from __future__ import annotations

from collections import deque
from collections.abc import Callable, Iterable
from dataclasses import dataclass
import json
import logging
import sqlite3
import threading
import time

from ..core.plugin_host import HostError
from . import channel_ingress, delivery_ledger
from .qq_restore import HostLifetime, LoginAttempt
from .run_context import CoordinationError
from .social import SocialError, social
from .social_actions import MUTATIONS

# Boot does not wait for this background task. Allow cold disk verification,
# native loading and account verification to finish on a busy machine.
RESTORE_SECONDS = 120
RESTORE_POLL_SECONDS = 0.2
GROUP_REVIEW_MAX_AGE = 30
log = logging.getLogger(__name__)


@dataclass(frozen=True)
class GroupAuthority:
    epoch: int
    lease: str
    generation: int
    host: HostLifetime | None


@dataclass(frozen=True)
class SessionPorts:
    """The coordinator owns transitions and attention; QQ only reads snapshots."""

    condition: threading.Condition
    transition: threading.Lock
    host_lifetime: Callable[[], HostLifetime | None]
    group_authority: Callable[[], GroupAuthority | None]
    busy: Callable[[], bool]
    unresolved: Callable[[], Iterable[sqlite3.Row]]
    configure: Callable[[Callable[[], bool], float], None]
    record: Callable[[dict], None]
    return_to_title: Callable[[], None]
    stop_timeout: float


class _Queue:
    """Bounded serial work. A retired thread cannot consume its successor's requests."""

    def __init__(self, condition, name, handle, *, capacity=1):
        self._condition = condition
        self._name = name
        self._handle = handle
        self._waiting = deque(maxlen=capacity)
        self._owner = None
        self.thread = None
        self._running = set()

    @property
    def busy(self):
        return bool(self._running)

    @property
    def pending(self):
        return self._waiting[-1] if self._waiting else None

    def submit(self, owner, item):
        # The owner selects the scope and submits under the same condition.
        if self._owner != owner:
            self.withdraw()
            self._owner = owner
        self._waiting.append(item)
        if self.thread is None:
            self.thread = threading.Thread(target=self._drain, name=self._name, daemon=True)
            self._running.add(self.thread)
            self.thread.start()

    def owns(self, owner):
        return self.thread is threading.current_thread() and self._owner == owner

    def withdraw(self):
        self._owner = None
        self.thread = None
        self._waiting.clear()
        return tuple(self._running)

    def _drain(self):
        worker = threading.current_thread()
        while True:
            with self._condition:
                if self.thread is not worker or not self._waiting:
                    if self.thread is worker:
                        self._owner = None
                    self._running.discard(worker)
                    self._condition.notify_all()
                    return
                item = self._waiting.popleft()
            try:
                self._handle(item)
            except (HostError, CoordinationError, SocialError, OSError, ValueError, TypeError, KeyError):
                # No proof means no login, dispatch or reconciliation. Errors
                # can include native credentials, so log only the task name.
                log.debug("%s stopped without confirmation", self._name)
            except Exception as error:
                log.warning("%s failed (%s)", self._name, type(error).__name__)


def _mutation(payload, params):
    method = payload.get("method")
    return params.get("pluginId") == "momo-qq" and (
        method == "channels.send" or method == "channels.action" and params.get("action") in MUTATIONS
    )


def _verified_receipt(owner, result, row, params):
    """Only proof about this account, peer, command and epoch can settle it."""
    if result.get("settled") is not True or result.get("executorQuiescent") is not True:
        return None
    receipt = result.get("receipt")
    if not isinstance(receipt, dict):
        return None
    if (
        receipt.get("hostInstance", owner.host_instance) != owner.host_instance
        or receipt.get("coreInstance", owner.core_id) != owner.core_id
    ):
        return None
    identity = {
        "commandId": row["command_id"],
        "runId": row["run_id"],
        "activityEpoch": row["epoch"],
        **{key: params.get(key) for key in ("pluginId", "accountId", "peerId")},
    }
    if any(receipt.get(key) != value for key, value in identity.items()):
        return None
    if receipt.get("status") == "closed_unknown":
        if receipt.get("deliveryStatus") != "unknown" or receipt.get("executorQuiescent") is not True:
            return None
    elif receipt.get("status") not in {"completed", "delivered", "failed"}:
        return None
    return receipt


class QQSession:
    def __init__(self, ports: SessionPorts):
        self._ports = ports
        self.restores = _Queue(ports.condition, "momo-qq-restore", self._restore)
        self.recovery = _Queue(ports.condition, "momo-qq-recovery", self._recover)
        self.reviews = _Queue(ports.condition, "momo-qq-relevance", self._review, capacity=32)

    def withdraw(self):
        """Cancel pending work before shutdown or a profile swap. Join outside the lock."""
        with self._ports.condition:
            workers = self.restores.withdraw() + self.recovery.withdraw() + self.reviews.withdraw()
            self._ports.condition.notify_all()
            return workers

    def schedule_restore(self):
        try:
            binding = social.native_restore_binding()
        except (SocialError, OSError, ValueError, KeyError, TypeError):
            return
        with self._ports.condition:
            owner = self._ports.host_lifetime()
            if not owner or not binding:
                self.restores.withdraw()
                return
            attempt = LoginAttempt(
                owner, binding, time.monotonic() + RESTORE_SECONDS, RESTORE_POLL_SECONDS
            )
            self.restores.submit(owner, attempt)

    def _restore(self, attempt: LoginAttempt):
        def current():
            with self._ports.condition:
                if (
                    not self.restores.owns(attempt.owner)
                    or self._ports.host_lifetime() != attempt.owner
                    or not attempt.remaining()
                    or self._ports.unresolved()
                ):
                    return False
            return social.native_restore_binding() == attempt.binding

        if attempt.verified(current):
            self._ports.configure(current, max(0.01, min(3, attempt.remaining())))

    def schedule_review(self, row):
        # Direct mentions and private messages bypass this optional classifier.
        with self._ports.condition:
            authority = self._ports.group_authority()
            if authority:
                # Use one classifier across lease changes. Older queued messages
                # recheck their original authority before making a model call.
                self.reviews.submit(self, (authority, time.monotonic() + GROUP_REVIEW_MAX_AGE, row))

    def _review(self, item):
        authority, expires, row = item

        def current():
            with self._ports.condition:
                return (
                    self.reviews.owns(self)
                    and time.monotonic() < expires
                    and self._ports.group_authority() == authority
                )

        if not current():
            return
        event = channel_ingress.review_group(row, still_current=current)
        if event is None:
            return
        with self._ports.condition:
            if current() and channel_ingress.allowed_group_reply(event, row["audience"]):
                if delivery_ledger.queue_observed_if_room(row["id"], row["text"]):
                    self._ports.condition.notify_all()

    def accept_receipt(self, applied: delivery_ledger.AppliedReceipt, receipt: dict):
        payload = applied.payload
        params = payload.get("params", payload)
        status = receipt["status"]
        if (
            payload.get("method") == "channels.action"
            and params.get("proactive") is True
            and status in {"completed", "unknown"}
        ):
            social.record_proactive_attempt(params)
        if (
            applied.previous_status in {"pending", "executing", "unknown"}
            and _mutation(payload, params)
            and status == "closed_unknown"
            and receipt.get("automatic") is True
            and receipt.get("executorQuiescent") is True
            and receipt.get("deliveryStatus") == "unknown"
        ):
            # Shutdown may already have retired the recovery worker. Preserve
            # its proof without automatically re-enabling the account next Boot.
            social.quarantine_command(params)
        if status == "unknown":
            self.schedule_recovery()

    def unknown_commands(self):
        rows = []
        for row in self._ports.unresolved():
            payload = json.loads(row["payload"])
            params = payload.get("params", payload)
            if _mutation(payload, params) and params.get("accountId"):
                rows.append((row, params))
        return rows

    def schedule_recovery(self):
        # Never block the sole plugin reader on an RPC it would need to answer.
        with self._ports.condition:
            owner = self._ports.host_lifetime()
            if owner and self.unknown_commands():
                self.recovery.submit(owner, owner)

    def _recover(self, owner: HostLifetime):
        def current():
            return self.recovery.owns(owner) and self._ports.host_lifetime() == owner

        with self._ports.transition:
            with self._ports.condition:
                settled = self._ports.condition.wait_for(
                    lambda: not current() or not self._ports.busy(),
                    timeout=self._ports.stop_timeout,
                )
                if not settled or not current():
                    return
            commands = self.unknown_commands()
            if not commands:
                return  # A coalesced duplicate cannot revoke the next meeting.
            for row, params in commands:
                with self._ports.condition:
                    if not current():
                        return
                    social.quarantine_command(params)
                result = owner.host.request(
                    "qq.settleUnknown",
                    {
                        "commandId": row["command_id"],
                        "accountId": params["accountId"],
                    },
                    timeout=self._ports.stop_timeout + 2,
                )
                with self._ports.condition:
                    if not current():
                        return
                    receipt = _verified_receipt(owner, result, row, params)
                    if receipt:
                        self._ports.record(receipt)
            with self._ports.condition:
                if not current() or self._ports.unresolved():
                    return
            # A successful settlement cannot perform Boot or grant new authority.
            self._ports.return_to_title()
