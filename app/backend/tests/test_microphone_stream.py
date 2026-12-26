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


def test_vad_interrupts_during_decode_and_discards_the_obsolete_transcript():
    import threading
    from types import SimpleNamespace

    from app.services.asr import SpeechSegment

    entered = threading.Event()
    release = threading.Event()

    def decode(data):
        entered.set()
        release.wait(2)
        return "obsolete"

    async def exercise():
        sent = []

        async def send(event):
            sent.append(event)

        delivery = TranscriptDelivery(send, True)
        segment = SpeechSegment(SimpleNamespace(_transcribe=decode), b"")
        try:
            await delivery.events([segment])
            assert await asyncio.to_thread(entered.wait, 1)
            await asyncio.wait_for(delivery.events([{"type": "speech_started"}]), 0.1)
            assert sent == [{"type": "speech_started"}]
        finally:
            release.set()
            await delivery.close()

    asyncio.run(exercise())


def test_finalizing_an_undecoded_segment_still_emits_once():
    from types import SimpleNamespace

    from app.services.asr import SpeechSegment

    async def exercise():
        sent = []

        async def send(event):
            sent.append(event)

        delivery = TranscriptDelivery(send, False)
        await delivery.events([SpeechSegment(SimpleNamespace(_transcribe=lambda _: "hello"), b"")])
        await delivery.drain()
        await delivery.drain()
        assert sent == [{"type": "transcript", "text": "hello", "sequence": 1}]

    asyncio.run(exercise())


@pytest.mark.parametrize("correction", [False, True])
def test_batched_completed_segments_keep_order_and_do_not_wait_for_next_packet(monkeypatch, correction):
    from types import SimpleNamespace

    from app.services.asr import SpeechSegment

    async def exercise():
        sent = []
        all_sent = asyncio.Event()

        async def correct(text):
            await asyncio.sleep(0)
            return text.upper()

        async def send(event):
            sent.append(event)
            if len(sent) == 3:
                all_sent.set()

        async def read():
            await all_sent.wait()
            return {"type": "websocket.disconnect"}

        monkeypatch.setattr(dictation, "correct", correct)
        delivery = TranscriptDelivery(send, correction)
        voice = SimpleNamespace(_transcribe=lambda data: data)
        try:
            await delivery.events([SpeechSegment(voice, s) for s in ("one", "two", "three")])
            await asyncio.wait_for(delivery.receive(read), 1)
            await delivery.drain()
        finally:
            await delivery.close()
        assert sent == [
            {"type": "transcript", "text": s.upper() if correction else s, "sequence": i}
            for i, s in enumerate(("one", "two", "three"), 1)
        ]

    asyncio.run(exercise())


@pytest.mark.parametrize("variant", ["equal", "changed", "longer", "failed", "interrupted", "stop"])
def test_preview_cannot_publish_or_charge_before_identical_final_audio(monkeypatch, variant):
    from types import SimpleNamespace

    from app.services.asr import SpeechSegment

    decoded = []
    billed = []

    def decode(pcm):
        decoded.append(pcm)
        if variant == "failed" and len(decoded) == 1:
            raise RuntimeError("preview not available")
        return "old" if len(decoded) == 1 else "new"

    async def correct(text):
        billed.append(text)
        return text + "!"

    monkeypatch.setattr(dictation, "correct", correct)

    async def exercise():
        sent = []

        async def send(event):
            sent.append(event)

        delivery = TranscriptDelivery(send, True)
        voice = SimpleNamespace(_transcribe=decode)
        try:
            await delivery.events([SpeechSegment(voice, b"pcm", preview=True)])
            assert delivery._preview
            await asyncio.wait_for(asyncio.wait((delivery._preview[1],)), 1)
            assert not sent and not billed and decoded == [b"pcm"]
            if variant == "stop":
                await delivery.close()
                await delivery.drain()
                assert not sent and not billed
                return
            if variant == "interrupted":
                await delivery.events([{"type": "speech_started"}])
                assert sent.pop() == {"type": "speech_started"}
            final = {"changed": b"PCm", "longer": b"pcm2"}.get(variant, b"pcm")
            await delivery.events([SpeechSegment(voice, final)])
            await delivery.drain()
            expected = "old" if variant == "equal" else "new"
            assert decoded == ([b"pcm"] if variant == "equal" else [b"pcm", final])
            assert billed == [expected]
            assert sent == [{"type": "transcript", "text": expected + "!", "sequence": 1}]
        finally:
            await delivery.close()
        assert not delivery._preview

    asyncio.run(exercise())


@pytest.mark.parametrize("disconnect", [False, True])
def test_cancel_while_finalizing_discards_pending_correction_and_queued_audio(monkeypatch, disconnect):
    from types import SimpleNamespace

    from app.api.asr import asr_stream
    from app.services import asr
    from app.services.asr import SpeechSegment

    first = asyncio.Event()
    calls, delivered = [], []
    closed = asyncio.Event()

    async def correct(text):
        calls.append(text)
        first.set()
        await asyncio.Event().wait()

    class Session:
        def warmup(self):
            pass

        def __init__(self, lang, *, microphone):
            assert microphone

        def flush(self):
            voice = SimpleNamespace(_transcribe=lambda text: text.decode())
            return [SpeechSegment(voice, b"one"), SpeechSegment(voice, b"two")]

        def close(self):
            pass

    class Socket:
        def __init__(self):
            self.finalized = False

        async def accept(self):
            pass

        async def receive(self):
            if not self.finalized:
                self.finalized = True
                return {"type": "websocket.receive", "text": '{"type":"finalize"}'}
            await first.wait()
            if disconnect:
                return {"type": "websocket.disconnect"}
            return {"type": "websocket.receive", "text": '{"type":"close"}'}

        async def send_json(self, event):
            delivered.append(event["type"])

        async def close(self):
            closed.set()

    monkeypatch.setattr(asr, "AsrSession", Session)
    monkeypatch.setattr(dictation, "enabled", lambda: True)
    monkeypatch.setattr(dictation, "correct", correct)

    async def exercise():
        await asyncio.wait_for(asr_stream(Socket()), 2)
        assert closed.is_set()
        assert calls == ["one"]
        assert delivered == ["ready"]

    asyncio.run(exercise())


@pytest.mark.parametrize("legacy", [True, False])
def test_punctuation_only_asr_noise_never_enters_chat_or_consumes_a_number(monkeypatch, legacy):
    from types import SimpleNamespace

    from app.services.asr import SpeechSegment

    corrected = []

    async def correct(text):
        corrected.append(text)
        return text

    monkeypatch.setattr(dictation, "correct", correct)

    async def exercise():
        sent = []

        async def send(event):
            sent.append(event)

        delivery = TranscriptDelivery(send, True)
        for text in ("。", " ,…！？ ", "嗯？", "あ", "42", "+"):
            event = {"type": "transcript", "text": text} if legacy else SpeechSegment(
                SimpleNamespace(_transcribe=lambda _, value=text: value), b""
            )
            await delivery.events([event])
            await delivery.drain()
        await delivery.close()
        assert corrected == ["嗯？", "あ", "42", "+"]
        assert [(v["text"], v["sequence"]) for v in sent] == [("嗯？", 1), ("あ", 2), ("42", 3), ("+", 4)]

    asyncio.run(exercise())
