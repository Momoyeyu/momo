"""Microphone transcript delivery tests with synthetic corrections only."""

import asyncio

import pytest

from app.services import dictation
from app.services.microphone_stream import TranscriptDelivery


@pytest.mark.parametrize("active, authorized", [(True, True), (True, False), (False, True)])
def test_local_dictionary_preparation_is_opt_in_and_never_delays_takeover(monkeypatch, active, authorized):
    import threading
    from types import SimpleNamespace

    started, release = threading.Event(), threading.Event()
    events = []

    def warm():
        events.append("dictionary")
        started.set()
        release.wait(3)

    async def send(event):
        events.append(event["type"])

    async def exercise():
        visit = SimpleNamespace(revision=4) if authorized else None
        delivery = TranscriptDelivery(send, active, desktop_visit=lambda: visit)
        monkeypatch.setattr(dictation, "prewarm", warm)
        try:
            await delivery.events([{"type": "speech_started"}])
            if active and authorized:
                assert await asyncio.to_thread(started.wait, 2)
            await delivery.events([{"type": "speech_started"}])
            await asyncio.sleep(0)
            assert events == (["speech_started", "dictionary", "speech_started"]
                              if active and authorized else ["speech_started", "speech_started"])
            await asyncio.wait_for(delivery.close(), .5)
        finally:
            release.set()

    asyncio.run(exercise())


def test_empty_desktop_endpoint_unlocks_typing_without_fabricating_a_transcript():
    from types import SimpleNamespace
    from app.services.asr import SpeechSegment

    async def exercise():
        visit, sent = SimpleNamespace(revision=15), []
        async def send(event):
            sent.append(event)
        delivery = TranscriptDelivery(send, False, desktop_visit=lambda: visit)
        voice = SimpleNamespace(_transcribe=lambda audio: "。")
        await delivery.events([{"type":"speech_started"}, SpeechSegment(voice, b"noise")])
        await delivery.drain()
        assert sent == [{"type":"speech_started"}, {"type":"speech_discarded", "revision":15, "utterance":1}]
        await delivery.close()

    asyncio.run(exercise())


def test_audio_already_at_the_port_has_priority_over_a_simultaneous_desktop_result():
    from types import SimpleNamespace
    from app.services.asr import SpeechSegment

    async def exercise():
        visit, sent = SimpleNamespace(revision=8), []
        voice = SimpleNamespace(_transcribe=lambda audio: audio)

        async def send(event):
            sent.append(event)

        async def read():
            return {"bytes": b"new speech"}

        delivery = TranscriptDelivery(send, False, desktop_visit=lambda: visit)
        onset = {"type":"speech_started"}
        try:
            await delivery.events([onset, SpeechSegment(voice, "old")])
            await asyncio.wait_for(delivery.pending, 2)
            assert (await delivery.receive(read))["bytes"]
            assert sent == [onset]
            await delivery.events([onset, SpeechSegment(voice, "current")])
            await delivery.drain()
            # A continuation is one input. Only an explicit correction
            # retires the original to a separate, recoverable draft.
            assert sent == [
                onset, onset, {"type": "transcript", "sequence": 1, "text": "old current", "utterance": 2},
            ]
        finally:
            await delivery.close()

    asyncio.run(exercise())


def test_a_preview_never_waits_in_the_shared_recognizer_queue(monkeypatch):
    from types import SimpleNamespace
    from app.services import asr

    def busy(*, blocking):
        assert not blocking
        return False

    calls = []
    monkeypatch.setattr(asr, "_rec_lock", SimpleNamespace(acquire=busy))
    voice = SimpleNamespace(_transcribe=lambda audio: calls.append(audio) or "confirmed")
    with pytest.raises(asr.AsrError):
        asr.SpeechSegment(voice, b"stale", preview=True).recognize()
    assert not calls
    assert asr.SpeechSegment(voice, b"latest").recognize() == "confirmed"
    assert calls == [b"latest"]


def test_a_batched_final_never_competes_with_its_own_stale_preview():
    from types import SimpleNamespace
    from app.services.asr import SpeechSegment

    async def exercise():
        sent, decoded = [], []

        async def send(event):
            sent.append(event)

        voice = SimpleNamespace(_transcribe=lambda audio: decoded.append(audio) or "whole phrase")
        delivery = TranscriptDelivery(send, False)
        try:
            await delivery.events([
                SpeechSegment(voice, b"early", preview=True),
                SpeechSegment(voice, b"final"),
            ])
            assert delivery._preview is None
            await delivery.drain()
            assert decoded == [b"final"]
            assert sent == [{"type":"transcript", "text":"whole phrase", "sequence":1}]
        finally:
            await delivery.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("stage", ["recognizing", "correcting", "ready"])
def test_desktop_correction_cannot_race_an_older_command_into_chat(monkeypatch, stage):
    import threading
    from types import SimpleNamespace
    from app.services.asr import SpeechSegment

    monkeypatch.setattr(dictation, "prewarm", lambda: None)

    gate = threading.Event()
    if stage != "recognizing":
        gate.set()
    corrected = []

    def decode(text):
        assert gate.wait(5)
        return text

    async def correct(text):
        corrected.append(text)
        if text == "click" and stage == "correcting":
            await asyncio.Event().wait()
        return text

    async def exercise():
        visit, sent = SimpleNamespace(revision=12), []

        async def send(event):
            sent.append(event)

        voice = SimpleNamespace(_transcribe=decode)
        delivery = TranscriptDelivery(send, True, desktop_visit=lambda: visit)
        onset = {"type": "speech_started"}
        monkeypatch.setattr(dictation, "correct", correct)
        try:
            await delivery.events([onset, SpeechSegment(voice, "click")])
            if stage == "correcting":
                # Start spelling only after the command has settled.
                await asyncio.wait_for(delivery.pending, 3)
                await delivery._advance(force=True)
                while not corrected:
                    await asyncio.sleep(.001)
            if stage == "ready":
                await asyncio.wait_for(delivery.pending, 3)
            await asyncio.wait_for(delivery.events([onset]), .5)
            assert sent[:2] == [onset, onset]
            await delivery.events([SpeechSegment(voice, "do not click")])
            gate.set()
            await delivery.drain()
            assert sent == [
                onset, onset, {"type": "speech_draft", "text": "click", "sequence": 1, "revision": 12, "utterance": 2},
                {"type": "transcript", "text": "do not click", "sequence": 2, "utterance": 2},
            ]
            # A stop never waits for a new correction request.
            assert corrected == (["click"] if stage == "correcting" else [])
        finally:
            gate.set()
            await delivery.close()

    asyncio.run(asyncio.wait_for(exercise(), 6))


def test_new_visit_cannot_restore_a_draft_from_the_previous_desktop(monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(dictation, "prewarm", lambda: None)

    async def slow(text):
        await asyncio.Event().wait()

    async def exercise():
        visit, sent = SimpleNamespace(revision=12), []

        async def send(event):
            sent.append(event)

        monkeypatch.setattr(dictation, "correct", slow)
        delivery = TranscriptDelivery(send, True, desktop_visit=lambda: visit)
        onset = {"type": "speech_started"}
        try:
            await delivery.events([onset, {"type": "transcript", "text": "private draft"}])
            visit = SimpleNamespace(revision=13)
            await delivery.events([onset])
            assert sent == [onset, onset]
        finally:
            await delivery.close()

    asyncio.run(exercise())


def test_revocation_during_local_decode_never_opens_a_spelling_request(monkeypatch):
    from types import SimpleNamespace
    from app.services.asr import SpeechSegment
    import threading

    async def exercise():
        visit, sent, requests = SimpleNamespace(revision=13), [], []
        started, resume = threading.Event(), threading.Event()

        def decode(_):
            started.set()
            assert resume.wait(4)
            return "earlier visit"

        async def send(event):
            sent.append(event)

        async def correct(text):
            requests.append(text)
            return text

        monkeypatch.setattr(dictation, "prewarm", lambda: None)
        monkeypatch.setattr(dictation, "correct", correct)
        delivery = TranscriptDelivery(send, True, desktop_visit=lambda: visit)
        onset = {"type":"speech_started"}
        try:
            await delivery.events([onset, SpeechSegment(SimpleNamespace(_transcribe=decode), b"old")])
            assert await asyncio.to_thread(started.wait, 2)
            visit = None
            resume.set()
            await delivery.drain()
            assert not requests and sent == [onset]
        finally:
            resume.set()
            await delivery.close()

    asyncio.run(exercise())


def test_a_phone_turn_does_not_convert_an_ordinary_follow_up_to_a_desktop_draft(monkeypatch):
    from types import SimpleNamespace

    async def exercise():
        visit, sent = SimpleNamespace(revision=5), []

        async def send(event):
            sent.append(event)

        async def slow(_):
            await asyncio.Event().wait()

        monkeypatch.setattr(dictation, "correct", slow)
        monkeypatch.setattr(dictation, "prewarm", lambda: pytest.fail("unexpected warmup"))
        delivery = TranscriptDelivery(send, True, desktop_visit=lambda: visit, phone_busy=lambda: True)
        onset = {"type":"speech_started"}
        try:
            await delivery.events([onset, {"type":"transcript", "text":"first"}, onset])
            assert sent == [onset, onset]
            await delivery.events([{"type":"transcript", "text":"second"}])
            await delivery.drain()
            assert sent == [onset, onset, {"type":"transcript", "text":"first second", "sequence":1, "utterance":2}]
            assert delivery._warm is None
        finally:
            await delivery.close()

    asyncio.run(exercise())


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
def test_batched_completed_segments_form_one_ordered_input_without_an_extra_packet(monkeypatch, correction):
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
            if event["type"] == "transcript":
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
            {"type": "transcript", "text": "ONE TWO THREE" if correction else "one two three", "sequence": 1}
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
            final = {"type": "transcript", "text": expected + "!", "sequence": 1}
            if variant == "interrupted":
                final["utterance"] = 1
            assert sent == [final]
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
        assert calls == ["one two"]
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
