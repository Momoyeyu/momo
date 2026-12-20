from typing import Literal
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from ..models.minecraft import Action, Connect, Owner, TaskCommand
from ..services import mods, minecraft_attach
from ..services.minecraft import minecraft, MinecraftError
from ..services.coordinator import CoordinationError
from ..services.vision import VisionError
from ..contracts.errors import HostError

router = APIRouter(prefix="/api/minecraft")


def invoke(fn, *args):
    if not mods.integration_root("momo.minecraft"):
        if fn == minecraft.status:
            return {"available": False, "active": False}
        raise HTTPException(409, "Enable the Minecraft Mod first")
    try:
        return fn(*args)
    except (MinecraftError, CoordinationError, VisionError, HostError) as error:
        raise HTTPException(409, str(error)) from error


@router.get("/status")
def status():
    from ..services.native_control import native_control
    return native_control.refresh_game_status() or invoke(minecraft.status)


@router.post("/connect")
def connect(body: Connect):
    return invoke(
        minecraft.connect,
        body.port,
        body.token,
        body.world,
        body.account,
        body.permissions,
        body.clientId,
        body.leaseId,
    )


@router.post("/stop")
def stop():
    return invoke(minecraft.stop)


@router.post("/actions")
def action(body: Action):
    args = (
        {"text": body.text}
        if body.action == "chat"
        else {"player": body.player, "durationMs": body.durationMs}
        if body.action == "follow"
        else {}
    )
    if body.action == "play":
        args = body.model_dump(
            include={
                "control",
                "blockIndex",
                "held",
                "text",
                "x",
                "y",
                "scroll",
                "key",
                "durationMs",
                "yaw",
                "pitch",
                "slot",
                "button",
            }
        )
    if body.action == "observe":
        from ..services.minecraft_observation import valid_view

        if not valid_view(body.query):
            raise HTTPException(422, "Unknown Minecraft view")
        args = minecraft.observation_request(body.query)
    return invoke(minecraft.execute, body.action, args, body.generation, body.clientId, body.leaseId)


class Attach(Owner):
    sessionId: str
    world: str
    account: str
    permissions: list[Literal["game.observe", "game.chat", "game.move", "game.modify"]]


class Install(BaseModel):
    instancePath: str


@router.get("/sessions")
def sessions():
    return invoke(minecraft_attach.sessions)


@router.post("/attach")
def attach(body: Attach):
    return invoke(
        minecraft_attach.attach,
        body.sessionId,
        body.world,
        body.account,
        body.permissions,
        body.clientId,
        body.leaseId,
    )


@router.post("/install")
def install(body: Install):
    return invoke(minecraft_attach.install, body.instancePath)


@router.post("/tasks")
def tasks(body: TaskCommand):
    if body.activityId and body.action != "task":
        raise HTTPException(422, "Historical activities are read-only")
    arguments = {}
    if body.action == "submit":
        if not body.taskId or not body.skill:
            raise HTTPException(422, "Task ID and skill required")
        arguments = {"taskId": body.taskId, "skill": body.skill, "args": body.args}
    elif body.action in {"task", "cancel"}:
        if body.action == "cancel" and not body.taskId:
            raise HTTPException(422, "Task ID required")
        if body.taskId:
            arguments = {"taskId": body.taskId}
        if body.action == "task" and body.query:
            arguments["query"] = body.query
        if body.activityId:
            if body.action != "task":
                raise HTTPException(422, "Historical activities are read-only")
            arguments["activityId"] = body.activityId
    elif body.action == "events":
        arguments = {"after": body.after}
    elif body.action == "capabilities" and body.skill:
        arguments = {"skill": body.skill}
    elif body.action in {"recipes", "places"}:
        arguments = {"query": body.query}
    return invoke(
        minecraft.execute, body.action, arguments, body.generation, body.clientId, body.leaseId
    )
