"""Shared game commands for typed requests and model tools."""

from typing import Literal
from pydantic import BaseModel, ConfigDict, Field


class Owner(BaseModel):
    clientId: str
    leaseId: str


class Connect(Owner):
    port: int = Field(default=17643, ge=1024, le=65535)
    token: str = Field(min_length=32, max_length=512)
    world: str = Field(min_length=1, max_length=300)
    account: str = Field(min_length=1, max_length=100)
    permissions: list[Literal["game.observe", "game.chat", "game.move", "game.modify"]]


class Action(Owner):
    generation: int
    action: Literal["observe", "chat", "follow", "play"]
    query: str = Field(default="", max_length=64)
    text: str = Field(default="", max_length=256)
    held: list[Literal["forward", "back", "left", "right", "jump", "sneak", "sprint"]] = Field(
        default_factory=list, max_length=7
    )
    x: float = Field(default=0.5, ge=0, le=1)
    y: float = Field(default=0.5, ge=0, le=1)
    scroll: float = Field(default=0, ge=-10, le=10)
    key: Literal["enter", "backspace", "tab", "left", "right", "up", "down", "escape"] = "enter"
    control: (
        Literal[
            "aim",
            "respawn",
            "screenClick",
            "screenScroll",
            "screenText",
            "screenKey",
            "resume",
            "forward",
            "back",
            "left",
            "right",
            "jump",
            "sneak",
            "sprint",
            "look",
            "attack",
            "mine",
            "use",
            "eat",
            "hotbar",
            "inventory",
            "close",
            "slot",
            "quickMove",
            "drop",
            "swapHands",
        ]
        | None
    ) = None
    blockIndex: int = Field(default=0, ge=0, le=7)
    yaw: float = Field(default=0, ge=-180, le=180)
    pitch: float = Field(default=0, ge=-90, le=90)
    slot: int = Field(default=0, ge=0, le=255)
    button: int = Field(default=0, ge=0, le=1)
    player: str = Field(default="", max_length=16)
    durationMs: int = Field(default=500, ge=1, le=10000)


class TaskCommand(Owner):
    model_config = ConfigDict(extra="forbid")
    generation: int
    action: Literal[
        "capabilities", "recipes", "places", "submit", "task", "events", "pause", "resume", "cancel"
    ]
    taskId: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,80}$")
    activityId: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{1,80}$")
    skill: str | None = Field(default=None, max_length=32)
    query: str = Field(default="", max_length=64)
    args: dict = Field(default_factory=dict)
    after: int = Field(default=0, ge=0)
