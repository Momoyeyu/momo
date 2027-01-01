"""Short-lived facts about the last local window task. No replayable commands."""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field

LIMIT = 8
LIFETIME = 45
NOTICE = "Check the current window before continuing. Never repeat an uncertain input. Ask the player if unclear."


@dataclass(frozen=True, slots=True, repr=False)
class DesktopAccess:
    """Identity of a local activation, without holding a plugin, process or user data."""
    client: str | None
    lease: str | None
    epoch: int
    host_id: int
    host_instance: str | None

    @classmethod
    def current(cls, runtime):
        owner = getattr(runtime, "owner", None) or {}
        host = runtime.host
        return cls(owner.get("clientId"), owner.get("leaseId"), runtime.epoch,
                   id(host), getattr(host, "host_instance", None))


@dataclass(frozen=True, slots=True, repr=False)
class ReviewHold:
    """Releasing a window cannot clear a pending check. Retain no actions in this hold."""
    access: DesktopAccess
    visit: object
    policy_version: int
    dispatched: float

    def active(self, access, visit, policy_version, now):
        return (0 <= now - self.dispatched <= LIFETIME and self.visit is visit
                and self.access == access and self.policy_version == policy_version)


@dataclass(slots=True)
class Step:
    seq: int
    action: str
    dispatched: float
    state: str = "unconfirmed"
    executed: bool | None = None
    checked: bool | None = None
    readback: str | None = None
    changed: bool | None = None
    awaiting_delivery: bool = False

    def acknowledge(self, receipt, *, requires_readback):
        """Keep the dispatch fact separate from the follow-up check."""
        self.executed = receipt["executed"]
        # Focus loss can retire a window before its read returns. A selection
        # always needs a fresh check, even when no change was necessary.
        self.awaiting_delivery = requires_readback or self.action == "select_text"
        if self.action in ("point", "guide") and receipt.get("indicated") is True:
            self.state = "indicated"
        elif self.action in ("set_checked", "select_text"):
            if receipt.get("verified") is True:
                self.state = "verified"
                self.checked = receipt.get("checked")
        else:
            self.state = "executed"

    def observe(self, receipt):
        if receipt.get("readback") == "unavailable":
            self.readback = "unavailable"
            self.state = "unconfirmed"
            self.awaiting_delivery = False
        elif receipt.get("view") in ("status", "changes", "overview"):
            self.readback = receipt["view"]
            if self.readback == "changes" and type(receipt.get("changed")) is bool:
                self.changed = receipt["changed"]

    @property
    def outcome(self):
        return "unconfirmed" if self.awaiting_delivery else self.state

    def summary(self):
        # Preserve the previous single-step contract. Dispatch alone is not confirmation.
        outcome = self.outcome if self.outcome in ("verified", "indicated") else "unconfirmed"
        result = {"action": self.action, "outcome": outcome, "notice": NOTICE}
        if self.checked is not None:
            result["checked"] = self.checked
        return result

    def evidence(self):
        result = {"seq": self.seq, "action": self.action, "state": self.outcome}
        for key in ("executed", "checked", "readback", "changed"):
            value = getattr(self, key)
            if value is not None:
                result[key] = value
        if self.awaiting_delivery:
            result["readback"] = "unavailable"
            result.pop("changed", None)
        return result


@dataclass(slots=True, repr=False)
class RecentSteps:
    """One run on one grant. Lifecycle and all mutation are under NativeControl.lock."""
    run_id: str
    access: DesktopAccess
    visit: object
    bundle: str
    policy_version: int
    steps: deque[Step] = field(default_factory=lambda: deque(maxlen=LIMIT))
    handed_back: bool = False
    interrupted: bool = False

    @property
    def last(self):
        return self.steps[-1] if self.steps else None

    def begin(self, action, now):
        step = Step(self.last.seq + 1 if self.last else 1, action, now)
        self.steps.append(step)
        return step

    def snapshot(self, now):
        # An old first step cannot borrow the lifetime of a newer one.
        steps = [s.evidence() for s in self.steps if 0 <= now - s.dispatched <= LIFETIME]
        if not steps or steps[-1]["seq"] != self.last.seq:
            return None
        handoff = {"handedBack": self.handed_back, "omitted": steps[0]["seq"] > 1,
                   "requiresCheck": self.requires_check(), "notice": NOTICE}
        return {"recentDesktopSteps": steps, "desktopHandoff": handoff}

    def requires_check(self):
        return self.last.outcome in ("unconfirmed", "handed_back") or (
            self.interrupted and self.last.outcome == "executed")
