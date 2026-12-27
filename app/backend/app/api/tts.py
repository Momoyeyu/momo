"""Speech IPC shared by the desktop port and standalone HTTP adapter."""
from __future__ import annotations

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, File, Header, HTTPException, Request, UploadFile
from fastapi.routing import APIRoute
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from ..contracts.portraits import PortraitId
from ..services import state, tts, tts_sessions, voice_catalog
from ..services.prompt import conversation_lang
from ..services.tts_text import SpeechTooLong
from .state import parse_revision


class VoiceRoute(APIRoute):
    """Pin older clients before multipart/JSON parsing can suspend the request."""

    def get_route_handler(self):
        handle = super().get_route_handler()
        if "POST" not in self.methods:
            return handle

        async def bound(request: Request):
            if "if-match" not in request.headers:
                headers = [*request.scope["headers"], (b"if-match", str(state.revision()).encode("ascii"))]
                request = Request({**request.scope, "headers": headers}, request.receive)
            return await handle(request)

        return bound


router = APIRouter(route_class=VoiceRoute)


class SpeechIntent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mood: Literal["neutral", "bright", "quiet", "comfort"] | None = None
    scene: Literal["chat", "morning", "day", "evening", "night", "intro", "preview", "replay"] | None = None
    pace: Literal["natural", "slower", "faster"] | None = None


Reading = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[A-Za-z一-鿿ぁ-ゟァ-ヿ々ー ]+$")]


class ExpectedVoice(BaseModel):
    """Local precondition only. No credential, imported filename, or transcript."""
    model_config = ConfigDict(extra="forbid", strict=True)

    engine: Literal["gpt-sovits", "index-tts"]
    choice: str = Field(min_length=1, max_length=48)
    portrait: PortraitId | None = None
    preset: str | None = Field(default=None, max_length=48)
    referenceVersion: str | None = Field(default=None, max_length=64)


class SpeechIn(BaseModel):
    input: str
    expectedVoice: ExpectedVoice | None = None
    lang: str | None = None
    intent: SpeechIntent | None = None
    pronunciations: dict[Reading, Reading] | None = Field(default=None, max_length=1)


class _SpeechResponse(StreamingResponse):
    """Observe disconnects while the provider is still generating its first byte."""

    def __init__(self, body: SpeechIn, expected_revision: int | None = None):
        self.speech = body
        self.expected_revision = expected_revision
        super().__init__((), media_type="audio/pcm", headers={"Cache-Control": "no-store"})

    async def stream_response(self, send):
        body = self.speech
        options = {}
        if self.expected_revision is not None:
            options["expected_revision"] = self.expected_revision
        if body.expectedVoice is not None:
            options["expected_voice"] = body.expectedVoice.model_dump(exclude_none=True)
        if body.intent:
            options["intent"] = body.intent.model_dump(exclude_none=True)
        if body.pronunciations:
            options["pronunciations"] = body.pronunciations
        try:
            stream = await tts.synthesize(body.input, body.lang or conversation_lang(), **options)
        except state.RevisionConflict as error:
            raise HTTPException(409, "speech.cancelled") from error
        except SpeechTooLong as error:
            raise HTTPException(status_code=422, detail="speech.line_too_long") from error
        except tts.TtsError as error:
            raise HTTPException(status_code=503, detail=str(error)) from error
        if stream is None:
            self.status_code = 204
            del self.headers["content-type"]
            return await super().stream_response(send)
        rate, chunks = stream
        self.headers["X-Sample-Rate"] = str(rate)
        self.body_iterator = chunks
        try:
            await super().stream_response(send)
        finally:
            await chunks.aclose()

    async def __call__(self, scope, receive, send):
        # The desktop port and recent ASGI servers both signal http.disconnect.
        # Cancel precisely the producer, leaving its upstream DELETE free to run.
        producer = asyncio.create_task(self.stream_response(send))
        disconnect = asyncio.create_task(self.listen_for_disconnect(receive))
        try:
            done, _ = await asyncio.wait((producer, disconnect), return_when=asyncio.FIRST_COMPLETED)
            if producer in done:
                await producer
        finally:
            disconnect.cancel()
            producer.cancel()
            await asyncio.gather(disconnect, producer, return_exceptions=True)


class VoiceSummary(BaseModel):
    id: str
    names: dict[str, str]
    language: Literal["zh", "ja", "en"]


class VoiceCatalog(BaseModel):
    voices: list[VoiceSummary]
    portraits: dict[str, str]


@router.get("/api/tts/voices")
def voices() -> VoiceCatalog:
    library = voice_catalog.catalog()
    return VoiceCatalog(
        voices=[VoiceSummary(id=v.id, names=v.names, language=v.language) for v in library.voices.values()],
        portraits=library.portraits,
    )


@router.get("/api/tts/voices/{id}", response_class=Response)
def voice_sample(id: str) -> Response:
    """Return canonical PCM for the local player. No settings, service or upload path."""
    preset = voice_catalog.catalog().voices.get(id)
    if preset is None:
        raise HTTPException(404, "speech.reference_missing")
    rate, pcm = preset.sample()
    return Response(pcm, media_type="audio/pcm", headers={"Cache-Control": "no-store", "X-Sample-Rate": str(rate)})


@router.post("/api/tts/speech")
async def speech(body: SpeechIn, if_match: Annotated[str | None, Header()] = None) -> StreamingResponse:
    if not body.input.strip():
        raise HTTPException(status_code=400, detail="input 为空")
    return _SpeechResponse(body, parse_revision(if_match))


@router.post("/api/tts/ref")
async def upload_ref(file: UploadFile = File(...), if_match: Annotated[str | None, Header()] = None) -> dict:
    """Bind the import to the profile that requested it, even for an older client."""
    expected = parse_revision(if_match)
    if expected is None:
        expected = state.revision()
    elif expected != state.revision():
        raise HTTPException(409, "speech.cancelled")
    data = await file.read(tts.MAX_REF_BYTES + 1)
    try:
        info = tts.save_ref(file.filename or "", data, expected_revision=expected)
    except state.RevisionConflict as e:
        raise HTTPException(409, "speech.cancelled") from e
    except tts.TtsError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    tts_sessions.sessions.wake()
    return {"ok": True, **info}


@router.get("/api/tts/status")
async def status() -> dict:
    return await tts.status()
