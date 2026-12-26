"""Local meeting actions shared by native commands and HTTP routes."""

from __future__ import annotations

from typing import TYPE_CHECKING

from . import pi_transport, stage_activity, tts_sessions

if TYPE_CHECKING:
    from ..contracts.startup import LeaseIn
    from .coordinator import Coordinator


def enter(runtime: Coordinator, body: LeaseIn):
    result = runtime.enter(body.clientId, body.leaseId, restore=body.restore)
    if marks := stage_activity.souvenirs():
        result["roomMarks"] = marks
    pi_transport.prewarm()
    tts_sessions.sessions.wake()
    return result


def heartbeat(runtime: Coordinator, body: LeaseIn):
    return runtime.heartbeat(body.clientId, body.leaseId)


def leave(runtime: Coordinator, body: LeaseIn):
    try:
        runtime.leave(body.clientId, body.leaseId)
    finally:
        tts_sessions.sessions.wake()
    return {"ok": True}
