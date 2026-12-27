"""Settings snapshot, revision-checked edits and full document compatibility."""
from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Body, Header, Response, HTTPException
from pydantic import BaseModel, ConfigDict

from ..contracts.portraits import PortraitId
from ..services import state

router = APIRouter()
REVISION_HEADER = "x-momo-settings-revision"


class SettingsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    general: dict[str, Any] | None = None
    llm: dict[str, Any] | None = None
    tts: dict[str, Any] | None = None
    extensions: list[dict[str, Any]] | None = None
    avatarId: PortraitId | None = None


def parse_revision(if_match: str | None) -> int | None:
    expected = None
    if if_match is not None:
        version = if_match[1:-1] if if_match.startswith('"') and if_match.endswith('"') else if_match
        if not version.isascii() or not version.isdecimal() or len(version) > 16:
            raise HTTPException(400, "Invalid settings revision")
        expected = int(version)
    return expected


def _save(operation, payload, if_match):
    expected = parse_revision(if_match)
    try:
        revision = operation(payload, expected)
    except state.RevisionConflict as error:
        raise HTTPException(409, "Settings changed") from error
    except ValueError as error:
        raise HTTPException(400, str(error)) from error
    except OSError as error:
        raise HTTPException(503, "Could not save settings") from error
    return Response(status_code=204, headers={REVISION_HEADER: str(revision)})


@router.get("/api/state")
def get_state(response: Response) -> dict[str, Any]:
    revision, document = state.snapshot()
    response.headers[REVISION_HEADER] = str(revision)
    response.headers["Cache-Control"] = "no-store"
    return document


@router.put("/api/state", status_code=204)
def put_state(payload: dict[str, Any] = Body(...), if_match: Annotated[str | None, Header()] = None) -> Response:
    return _save(state.replace, payload, if_match)


@router.patch("/api/state", status_code=204)
def patch_state(changes: SettingsPatch, if_match: Annotated[str, Header()]) -> Response:
    payload = changes.model_dump(exclude_none=True)
    if not payload:
        raise HTTPException(400, "Expected a settings edit")
    return _save(state.apply, payload, if_match)
