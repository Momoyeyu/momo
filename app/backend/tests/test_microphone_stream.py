"""Microphone transcript delivery tests with synthetic corrections only."""

import asyncio

import pytest

from app.services import dictation
from app.services.microphone_stream import TranscriptDelivery


@pytest.mark.parametrize("outcome", ["error", "blank"])
def test_failed_or_blank_correction_delivers_original_exactly_once(monkeypatch, outcome):
    original = "先别开 b g m。"

    async def correct(text):
        if outcome == "error":
            raise RuntimeError("correction unavailable")
        return "  "

    monkeypatch.setattr(dictation, "correct", correct)

    async def exercise():
        sent = []

        async def send(event):
            sent.append(event)

        delivery = TranscriptDelivery(send, True)
        await delivery.events([{"type": "transcript", "text": original}])
        await asyncio.wait_for(delivery.drain(), 1)
        await delivery.close()
        assert sent == [{"type": "transcript", "text": original, "sequence": 1}]
        assert delivery.pending is None

    asyncio.run(exercise())


def test_websocket_disconnect_with_pending_correction_then_close_emits_nothing(monkeypatch):
    started = asyncio.Event()
    never = asyncio.Event()
    finished = asyncio.Event()

    async def pending_correct(text):
        started.set()
        try:
            await never.wait()
        finally:
            finished.set()
        return "should not be delivered"

    monkeypatch.setattr(dictation, "correct", pending_correct)

    async def exercise():
        baseline_tasks = set(asyncio.all_tasks())
        sent = []

        async def send(event):
            sent.append(event)

        delivery = TranscriptDelivery(send, True)

        async def read_websocket():
            return {"type": "websocket.disconnect", "code": 1000}

        try:
            await delivery.events([{"type": "transcript", "text": "断线前的话。"}])
            await asyncio.wait_for(started.wait(), 1)
            message = await asyncio.wait_for(delivery.receive(read_websocket), 1)
            assert message["type"] == "websocket.disconnect"
            assert sent == []
            await delivery.close()
            assert delivery.pending is None
            assert finished.is_set()
            assert sent == []
            assert not (set(asyncio.all_tasks()) - baseline_tasks)
        finally:
            never.set()
            await delivery.close()

    asyncio.run(exercise())


def test_disabled_correction_delivers_two_inputs_separately_without_model(monkeypatch):
    calls = []

    async def forbidden_correct(text):
        calls.append(text)
        raise AssertionError("model correction must not be called")

    monkeypatch.setattr(dictation, "correct", forbidden_correct)

    async def exercise():
        sent = []

        async def send(event):
            sent.append(event)

        delivery = TranscriptDelivery(send, False)
        try:
            for text in ("第一段原话", "第二段原话"):
                await delivery.events([{"type": "transcript", "text": text}])
            await delivery.drain()
            await delivery.close()
            assert sent == [
                {"type": "transcript", "text": "第一段原话", "sequence": 1},
                {"type": "transcript", "text": "第二段原话", "sequence": 2},
            ]
            assert calls == []
            assert delivery.pending is None
        finally:
            await delivery.close()

    asyncio.run(exercise())
