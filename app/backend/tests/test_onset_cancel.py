"""Cancellation must not block new speech onset or websocket close."""

import asyncio

from app.services import dictation
from app.services.microphone_stream import TranscriptDelivery


def test_onset_and_close_ignore_slow_cancel_cleanup(monkeypatch):
    release = asyncio.Event()
    cancelled = asyncio.Event()
    entered = asyncio.Event()
    jobs = []

    async def stubborn_correct(text):
        jobs.append(asyncio.current_task())
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            await release.wait()
            return f"迟到的改稿：{text}"

    monkeypatch.setattr(dictation, "correct", stubborn_correct)

    async def exercise():
        sent = []

        async def send(event):
            sent.append(event)

        delivery = TranscriptDelivery(send, True)
        onset = {"type": "speech_started"}
        expected = [onset]
        try:
            await delivery.events([{"type": "transcript", "text": "前一段原文"}])
            await asyncio.wait_for(entered.wait(), 1)
            entered.clear()
            await asyncio.wait_for(delivery.events([{"type": "speech_started"}]), 0.2)
            await asyncio.wait_for(cancelled.wait(), 0.2)
            assert not release.is_set()
            assert sent == expected

            # A retracted continuation leaves only a recoverable draft,
            # even while cancellation of the provider call is still blocked.
            await delivery.events([{"type": "speech_discarded"}])
            expected.extend([{"type":"speech_draft", "text":"前一段原文", "sequence":1, "utterance":1},
                             {"type":"speech_discarded", "utterance":1}])
            assert sent == expected
            await delivery.events([onset, {"type": "transcript", "text": "第二段原文"}])
            expected.append(onset)
            await asyncio.wait_for(entered.wait(), 1)
            await asyncio.wait_for(delivery.close(), 0.2)
            assert len(jobs) == 2 and not release.is_set()
            assert sent == expected

            release.set()
            await asyncio.wait_for(asyncio.gather(*jobs, return_exceptions=True), 1)
            await delivery.drain()
            assert sent == expected
        finally:
            release.set()
            await asyncio.wait_for(asyncio.gather(*jobs, return_exceptions=True), 1)
            await asyncio.wait_for(delivery.close(), 1)

    try:
        asyncio.run(exercise())
    finally:
        release.set()
