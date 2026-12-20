"""Desktop application control and explicit player-selected game windows."""

from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from ..services.native_control import native_control
from .app_permissions import require_desktop, system_permission_detail

router = APIRouter(prefix="/api/computer/native")


class TargetQuery(BaseModel):
    plugin: Literal["computer", "browser"] = "computer"
    purpose: Literal["minecraft"] | None = None


class Owner(TargetQuery):
    clientId: str
    leaseId: str


class Start(Owner):
    windowId: int = Field(gt=0, strict=True)
    ownerPid: int = Field(gt=0, strict=True)
    permissions: list[Literal["observe", "interact"]]
    selection: str | None = Field(default=None, min_length=32, max_length=32, pattern="^[a-f0-9]{32}$")


class StopGame(BaseModel):
    purpose: Literal["minecraft"]
    generation: int = Field(gt=0, strict=True)


def call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except Exception as error:
        raise HTTPException(
            409, system_permission_detail(error) or "Application unavailable or permission denied"
        ) from None


@router.post("/targets")
def targets(body: TargetQuery, request: Request):
    require_desktop(request)
    scope = {"purpose": body.purpose} if body.purpose else {}
    return call(native_control.targets, body.plugin, **scope)


@router.get("/status")
def status():
    return native_control.status()


@router.post("/start")
def start(body: Start, request: Request):
    scope = {}
    if body.purpose or body.selection:
        require_desktop(request)
        scope = {"purpose": body.purpose, "selection": body.selection}
    return call(
        native_control.start,
        body.windowId,
        body.ownerPid,
        body.permissions,
        body.clientId,
        body.leaseId,
        body.plugin,
        **scope,
    )


@router.post("/stop")
def stop(request: Request, body: StopGame | None = None):
    if body:
        require_desktop(request)
        return call(native_control.stop, game_generation=body.generation)
    return call(native_control.stop)


@router.post("/frame")
def frame(body: Owner):
    return call(native_control.frame, body.clientId, body.leaseId)
