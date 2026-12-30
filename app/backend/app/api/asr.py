"""Microphone only. Native IPC and WebSocket share the same final transcript.

Input is mono s16le at 16 kHz, followed by finalize or close. Output is ready,
speech_started, optional speech_progress, transcript, speech_draft,
speech_discarded, finalized, or error.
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
    source = activity.get("source")
    if source == "meeting":
        source = activity.get("toolSource")
    return source not in (None, "meeting", "virtual")


def _meeting_owner():
    from ..services.coordinator import runtime

    if not runtime.started:
        return None
    with runtime.condition:
        lease = runtime.active_meeting_id()
        return (runtime.owner["clientId"], lease, runtime.epoch) if lease else None


@router.get("/api/asr/status")
def asr_status() -> dict[str, Any]:
    """内置引擎状态：ready=false 时 missing 列出缺失文件。"""
    return asr.status("auto" if dictation.enabled() else conversation_lang())


@router.websocket("/api/asr/stream")
async def asr_stream(ws: WebSocket) -> None:
    await ws.accept()
    correction = dictation.enabled()
    lang = "auto" if correction else conversation_lang()
    owner = _meeting_owner()
    startup = _desktop_visit() if owner and not _phone_busy() else None
    if startup and (startup.lease, startup.epoch) != owner[1:]:
        startup = None
    progress = 0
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

    samples = 0
    delivery = TranscriptDelivery(
        ws.send_json, correction, desktop_visit=_desktop_visit, phone_busy=_phone_busy,
        owner=_meeting_owner, audio_time=lambda: samples / asr.SAMPLE_RATE,
    )
    warm = asyncio.create_task(asyncio.to_thread(session.warmup))
    try:
        await ws.send_json({"type": "ready", "language": asr.status(lang)["language"]})
        while True:
            if warm.done() and not warm.cancelled():
                warm.result()
            msg = await delivery.receive(ws.receive)
            if msg["type"] == "websocket.disconnect" or _meeting_owner() != owner:
                break
            chunk = msg.get("bytes")
            if chunk:
                frames = await asyncio.to_thread(session.feed, chunk)
                samples += len(chunk) // 2
                await delivery.events(frames)
                # Progress covers up to 8 s of buffered input plus the
                # first live frames. An onset always ends this shortcut.
                if not startup:
                    continue
                if any(isinstance(frame, dict) and frame.get("type") == "speech_started" for frame in frames):
                    startup = None
                    continue
                if samples - progress < 4096:
                    continue
                if startup != _desktop_visit() or _meeting_owner() != owner or _phone_busy():
                    startup = None
                    continue
                progress = samples
                await ws.send_json({"type": "speech_progress", "samples": samples})
                if samples >= 8 * asr.SAMPLE_RATE + 4096:
                    startup = None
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
