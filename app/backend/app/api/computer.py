import platform
from typing import Literal

from fastapi import APIRouter, HTTPException, UploadFile, File, Form, Request
from pydantic import BaseModel, Field, StrictBool
from ..services.computer import computer, ComputerError
from ..services.app_permissions import DesktopPermissionError
from ..services.vision import VisionError, MAX_BYTES
from ..services.coordinator import CoordinationError, runtime
from ..contracts.errors import HostError, LlmError
from .app_permissions import require_desktop, system_permission_detail

router = APIRouter(prefix='/api/computer')

def invoke(fn, *args):
    try: return fn(*args)
    except (ComputerError, DesktopPermissionError, VisionError, CoordinationError, HostError, LlmError) as error:
        raise HTTPException(409, system_permission_detail(error) or str(error)) from error

class Settings(BaseModel):
    proactive: bool = False
    reactions: bool = False
class Start(Settings):
    source: str = Field(min_length=1,max_length=200)
class Ask(BaseModel):
    question: str = Field(min_length=1,max_length=4000)
    generation: int
    clientId: str
    leaseId: str

@router.get('/status')
def status(): return computer.snapshot()
@router.post('/start')
def start(body: Start): return invoke(computer.start,body.source,body.proactive,body.reactions)
@router.post('/stop')
def stop():
    computer.revoke_pet_observation()
    result = computer.stop()
    if runtime.host: invoke(runtime.host.request,'computer.stop')
    return result
@router.patch('/settings')
def settings(body: Settings):
    return computer.configure(body.proactive,body.reactions)
@router.post('/frames')
async def frames(generation: int = Form(...), file: UploadFile = File(...)):
    try:
        raw = await file.read(MAX_BYTES+1)
        from asyncio import to_thread
        return await to_thread(invoke,computer.capture,raw,generation)
    finally: await file.close()
@router.post('/ask')
def ask(body: Ask): raise HTTPException(410, "Use the main chat for screen questions")

class React(BaseModel):
    generation: int
    clientId: str
    leaseId: str

@router.post("/react")
def react(body: React): raise HTTPException(410, "Use /api/chat/screen-reaction for acknowledged conversation output")

class DesktopFrame(BaseModel):
    clientId: str
    leaseId: str

class DesktopPresence(DesktopFrame):
    mode: Literal['pet', 'chat']
    revision: int = Field(strict=True, gt=0, le=2**53-1)
    visitRevision: int | None = Field(default=None, strict=True, gt=0, le=2**53-1)
    observation: StrictBool
    liveWindow: StrictBool = False
    actionSpeed: Literal['deliberate', 'balanced', 'fast'] = 'balanced'


def _follow_issue():
    """Availability hint only. No native window discovery and no provider probe."""
    from ..services import vision
    try:
        version = tuple(int(part) for part in platform.mac_ver()[0].split('.')[:2])
    except ValueError:
        return 'system'
    if version < (14, 2):
        return 'system'
    return None if vision.enabled() else 'vision'


@router.post('/desktop/presence')
def desktop_presence(body: DesktopPresence, request: Request):
    require_desktop(request)
    # Explicit false/balanced is also a preference request. It must not
    # accidentally become an ordinary initial grant after a stop.
    provided = body.model_dump(exclude_unset=True)
    receipt = invoke(computer.set_presence, body.clientId, body.leaseId, body.mode, body.revision, body.observation,
                     provided.get('liveWindow'), provided.get('actionSpeed'), body.visitRevision)
    if receipt.get('observation') and body.visitRevision is None:
        issue = _follow_issue()
        if issue:
            receipt['liveWindowIssue'] = issue
    return receipt


class DesktopObservation(DesktopFrame):
    enabled: bool

@router.post('/desktop/frame')
def desktop_frame(body: DesktopFrame):
    invoke(runtime.require_meeting,body.clientId,body.leaseId)
    return invoke(computer.desktop_frame)

@router.post('/desktop/observation')
def desktop_observation(body: DesktopObservation):
    invoke(runtime.require_meeting,body.clientId,body.leaseId)
    return computer.set_desktop_allowed(body.enabled)

class ObservationPreference(BaseModel):
    enabled: bool

@router.patch('/desktop/observation')
def desktop_observation_preference(body: ObservationPreference, request: Request):
    require_desktop(request)
    return computer.set_desktop_allowed(body.enabled)
