"""Speech IPC shared by the desktop port and standalone HTTP adapter."""
from __future__ import annotations

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, File, HTTPException, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from ..services import tts, tts_sessions, voice_catalog
from ..services.prompt import conversation_lang
from ..services.tts_text import SpeechTooLong

router = APIRouter()


class SpeechIntent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mood: Literal["neutral", "bright", "quiet", "comfort"] | None = None
    scene: Literal["chat", "morning", "day", "evening", "night", "intro", "preview", "replay"] | None = None
    pace: Literal["natural", "slower", "faster"] | None = None


Reading = Annotated[str, Field(min_length=1, max_length=64, pattern=r"^[A-Za-z一-鿿ぁ-ゟァ-ヿ々ー ]+$")]


class SpeechIn(BaseModel):
    input: str
    lang: str | None = None
    intent: SpeechIntent | None = None
    pronunciations: dict[Reading, Reading] | None = Field(default=None, max_length=1)


class _SpeechResponse(StreamingResponse):
    """Observe disconnects while the provider is still generating its first byte."""

    def __init__(self, body: SpeechIn):
        self.speech = body
        super().__init__((), media_type="audio/pcm", headers={"Cache-Control": "no-store"})

    async def stream_response(self, send):
        body = self.speech
        options = {}
        if body.intent:
            options["intent"] = body.intent.model_dump(exclude_none=True)
        if body.pronunciations:
            options["pronunciations"] = body.pronunciations
        try:
            stream = await tts.synthesize(body.input, body.lang or conversation_lang(), **options)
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
async def speech(body: SpeechIn) -> StreamingResponse:
    if not body.input.strip():
        raise HTTPException(status_code=400, detail="input 为空")
    return _SpeechResponse(body)


@router.post("/api/tts/ref")
async def upload_ref(file: UploadFile = File(...)) -> dict:
    """上传参考音频。重复上传覆盖旧文件（state 里只记文件名）。"""
    data = await file.read(tts.MAX_REF_BYTES + 1)
    try:
        info = tts.save_ref(file.filename or "", data)
    except tts.TtsError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    tts_sessions.sessions.wake()
    return {"ok": True, **info}


@router.get("/api/tts/status")
async def status() -> dict:
    return await tts.status()
