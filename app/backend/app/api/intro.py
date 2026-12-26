"""First-run guidance uses existing settings; no reset or skip endpoint."""
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel
from ..services import coordinator, intro
from ..contracts.errors import LlmError
from .probe import Probe

router=APIRouter()

# Only forward known failure categories. Provider diagnostics can contain
# credentials, URLs or even the full response.
_CHECK_FAILURES = {
    "llm timeout": (504, "Model check timed out"),
    "http 408": (504, "Model check timed out"),
    "http 504": (504, "Model check timed out"),
    "llm unreachable": (502, "Model service unreachable"),
    "http 502": (502, "Model service unreachable"),
    "http 429": (429, "Model service busy"),
    "http 503": (503, "Model service busy"),
}

class LanguageIn(BaseModel):
    lang:str

@router.get('/api/intro')
def status():
    return intro.status()

@router.post('/api/intro/language')
def language(body:LanguageIn):
    try:return intro.confirm_language(body.lang)
    except ValueError as error:raise HTTPException(409,str(error)) from error

@router.post('/api/intro/verify')
def verify(body:Probe):
    config = body.model_dump()
    try:
        return intro.verify(config)
    except (ValueError, LlmError) as error:
        intro.invalidate_configuration(config)
        failure = _CHECK_FAILURES.get(str(error)) if isinstance(error, LlmError) else None
        status, detail = failure or (409, "Check the model configuration and tool-call support")
        raise HTTPException(status, detail) from error

@router.post('/api/intro/finish')
def finish():
    try:return intro.finish(coordinator.runtime)
    except ValueError as error:raise HTTPException(409,str(error)) from error


@router.post('/api/intro/tts')
def tts():
    try:return intro.complete_tts()
    except ValueError as error:raise HTTPException(409,str(error)) from error

@router.post('/api/intro/memory')
def memory():
    try:return intro.confirm_memory()
    except ValueError as error:raise HTTPException(409,str(error)) from error

@router.post('/api/intro/acknowledge')
def acknowledge():
    try:return intro.acknowledge()
    except ValueError as error:raise HTTPException(409,str(error)) from error
