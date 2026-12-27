"""Microphone only. Native IPC and WebSocket share the same final transcript.

Input is mono s16le at 16 kHz, followed by finalize or close. Output is ready,
speech_started, a final transcript or held desktop draft, finalized, or error.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any, NamedTuple

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from ..services import asr, dictation
from ..services.microphone_stream import TranscriptDelivery
from ..services.prompt import conversation_lang

router = APIRouter()


class _SpeechVisit(NamedTuple):
    lease: str
    epoch: int
    revision: int


def _desktop_visit():
    from ..services.computer import computer
    from ..services.coordinator import runtime

    if runtime.focus:
        return None
    visit = computer.pet_visit()
    # A new speed or reader may replace the window binding while the player
    # is saying stop. Only a change of authority should retire the utterance.
    return _SpeechVisit(visit.lease, visit.epoch, visit.revision) if visit and visit.observation else None


def _phone_busy():
    from ..services.coordinator import runtime

    activity = runtime.activity or {}
    return activity.get("source") == "qq" or activity.get("toolSource") == "qq"


@router.get("/api/asr/status")
def asr_status() -> dict[str, Any]:
    """内置引擎状态：ready=false 时 missing 列出缺失文件。"""
    return asr.status("auto" if dictation.enabled() else conversation_lang())


@router.websocket("/api/asr/stream")
async def asr_stream(ws: WebSocket) -> None:
    await ws.accept()
    correction = dictation.enabled()
    lang = "auto" if correction else conversation_lang()
    opening = asyncio.create_task(asyncio.to_thread(asr.AsrSession, lang, microphone=True))
    try:
        session = await asyncio.shield(opening)
    except asyncio.CancelledError:

        def discard(job):
            if not job.cancelled() and job.exception() is None:
                job.result().close()

        opening.add_done_callback(discard)
        raise
    except asr.AsrError as e:
        await ws.send_json({"type": "error", "message": str(e)})
        await ws.close()
        return

    delivery = TranscriptDelivery(ws.send_json, correction, desktop_visit=_desktop_visit, phone_busy=_phone_busy)
    warm = asyncio.create_task(asyncio.to_thread(session.warmup))
    try:
        await ws.send_json({"type": "ready", "language": asr.status(lang)["language"]})
        while True:
            if warm.done() and not warm.cancelled():
                warm.result()
            msg = await delivery.receive(ws.receive)
            if msg["type"] == "websocket.disconnect":
                break
            chunk = msg.get("bytes")
            if chunk:
                await delivery.events(await asyncio.to_thread(session.feed, chunk))
                continue
            text = msg.get("text")
            if not text:
                continue
            try:
                cmd = json.loads(text).get("type")
            except (ValueError, AttributeError):
                cmd = None
            if cmd == "finalize":
                await delivery.events(await asyncio.to_thread(session.flush))
                await delivery.finalize()
            elif cmd == "close":
                break
    except WebSocketDisconnect:
        pass
    except asr.AsrError:
        await ws.send_json({"type": "error", "message": "内置语音识别不可用，请检查模型资源"})
    finally:
        # Submit cleanup before the first await. The host can cancel this
        # handler a second time while a disconnected socket is shutting down.
        warm.cancel()
        release = asyncio.get_running_loop().run_in_executor(None, session.close)
        await delivery.close()
        await asyncio.gather(warm, return_exceptions=True)
        await asyncio.shield(release)
        try:
            await ws.close()
        except (RuntimeError, WebSocketDisconnect):
            pass
