"""Microphone only. Native IPC and WebSocket share the same final transcript.

Input is mono s16le at 16 kHz, followed by finalize or close. Output is ready,
speech_started, one transcript per segment, finalized, or error.
"""
from __future__ import annotations

import asyncio
import json
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from ..services import asr, dictation
from ..services.microphone_stream import TranscriptDelivery
from ..services.prompt import conversation_lang

router = APIRouter()


@router.get("/api/asr/status")
def asr_status() -> dict[str, Any]:
    """内置引擎状态：ready=false 时 missing 列出缺失文件。"""
    return asr.status("auto" if dictation.enabled() else conversation_lang())


@router.websocket("/api/asr/stream")
async def asr_stream(ws: WebSocket) -> None:
    await ws.accept()
    correction = dictation.enabled()
    lang = "auto" if correction else conversation_lang()
    try:
        session = await asyncio.to_thread(asr.AsrSession, lang, microphone=True)
    except asr.AsrError as e:
        await ws.send_json({"type": "error", "message": str(e)})
        await ws.close()
        return

    delivery = TranscriptDelivery(ws.send_json, correction)
    try:
        await ws.send_json({"type": "ready", "language": asr.status(lang)["language"]})
        while True:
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
                await delivery.drain()
                await ws.send_json({"type": "finalized"})
            elif cmd == "close":
                break
    except WebSocketDisconnect:
        pass
    finally:
        await delivery.close()
        await asyncio.to_thread(session.close)
        try:
            await ws.close()
        except (RuntimeError, WebSocketDisconnect):
            pass
