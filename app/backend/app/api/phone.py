"""Read-only phone projections and web change notifications."""

from __future__ import annotations

import asyncio
import json

from fastapi import APIRouter, HTTPException, Response
from fastapi.responses import StreamingResponse

from ..services import phone, phone_events
from ..services.social import SocialError

router = APIRouter(prefix="/api/phone")


@router.get("")
def phone_surface(response: Response, peer: str | None = None, before: int | None = None, app: str = "momo-qq",
                  beforeSend: str | None = None, policyRevision: int | None = None):
    response.headers["Cache-Control"] = "no-store"
    return phone.snapshot(peer, before, app, before_send=beforeSend, policy_revision=policyRevision)


async def _event_stream():
    change = phone_events.current()
    yield f"data: {json.dumps(change)}\n\n"
    while True:
        try:
            change = await asyncio.wait_for(phone_events.next_change(change["revision"]), timeout=20)
        except TimeoutError:
            yield ": keep-alive\n\n"
        else:
            yield f"data: {json.dumps(change)}\n\n"


@router.get("/events", response_class=StreamingResponse)
async def phone_changes():
    return StreamingResponse(
        _event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@router.get("/qq/friends/{peer}")
def phone_qq_friend(peer: str):
    try:
        return phone.qq_friend(peer)
    except SocialError as error:
        raise HTTPException(404, str(error)) from error
