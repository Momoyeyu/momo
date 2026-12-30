"""One microphone turn can span several Silero cuts. All samples are synthetic."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services import asr, dictation
from app.services.microphone_stream import TranscriptDelivery

ONSET = {"type": "speech_started"}
NOISE = {"type": "speech_discarded"}


def audio(text, *, preview=False, source=None):
    voice = source or SimpleNamespace(_decode=lambda data: asr.Recognition(data.decode()))
    return asr.SpeechSegment(voice, text.encode(), preview=preview)


class Sink(list):
    async def send(self, item):
        self.append(item)

    @property
    def words(self):
        return [item["text"] for item in self if item["type"] == "transcript"]


@pytest.mark.parametrize("preview", ["", "。", "  "])
def test_an_empty_preview_cannot_erase_the_confirmed_audio(preview):
    async def exercise():
        seen = []
        def decode(_):
            seen.append(True)
            return preview if len(seen) == 1 else "先不要点击"
        voice = SimpleNamespace(_decode=lambda data: asr.Recognition(decode(data)))
        out = Sink()
        stream = TranscriptDelivery(out.send, False)
        try:
            await stream.events([ONSET, audio("same", preview=True, source=voice)])
            await asyncio.wait_for(stream._preview[1], 2)
            await stream.events([audio("same", source=voice)])
            await stream.drain()
            assert out.words == ["先不要点击"]
            assert len(seen) == 2
        finally:
            await stream.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("stage", ["pending", "decoded"])
def test_reentry_keeps_earlier_words_and_corrects_the_whole_turn_once(monkeypatch, stage):
    async def exercise():
        out, started, release = Sink(), asyncio.Event(), asyncio.Event()
        correct = AsyncMock(side_effect=lambda text: text)
        monkeypatch.setattr(dictation, "correct", correct)
        stream = TranscriptDelivery(out.send, True)
        decode = stream._decode

        async def delayed(segment):
            started.set()
            await release.wait()
            return await decode(segment)

        monkeypatch.setattr(stream, "_decode", delayed)
        try:
            await stream.events([ONSET, audio("Please open the")])
            await asyncio.wait_for(started.wait(), 2)
            if stage == "decoded":
                release.set()
                await asyncio.wait_for(asyncio.shield(stream.pending), 2)
            await asyncio.wait_for(stream.events([ONSET]), .5)
            assert out == [ONSET, ONSET]
            correct.assert_not_called()
            release.set()
            await stream.events([audio("settings menu.")])
            await stream.drain()
            assert out.words == ["Please open the settings menu."]
            correct.assert_awaited_once_with(out.words[0])
        finally:
            release.set()
            await stream.close()

    asyncio.run(exercise())


async def wait_for_decode(stream):
    await asyncio.wait_for(asyncio.shield(stream.pending), 3)
    await stream.events([])


@pytest.mark.parametrize("first,second", [
    ("打开那个。", "显示网格"), ("我叫。", "小雨"), ("不要。", "点击。"),
    ("Please open the.", "display settings."), ("My name is.", "Alice."),
    ("Do not.", "press it."), ("設定画面の。", "メニューを開いて。"), ("私の名前は。", "みさき。"),
    ("点删除。", "不对，先别点删除。"), ("Click delete.", "No, don't click it."),
    ("削除ボタンを押して。", "違う、まだ押さないで。"),
])
@pytest.mark.parametrize("gap", [300, 400, 600, 900])
def test_opening_and_negation_survive_a_thinking_pause(first, second, gap, monkeypatch):
    async def exercise():
        out, clock = Sink(), 0.
        correct = AsyncMock(side_effect=lambda text: text)
        monkeypatch.setattr(dictation, "correct", correct)
        stream = TranscriptDelivery(out.send, True, audio_time=lambda: clock)
        try:
            await stream.events([ONSET])
            # Even a 300 ms gap can produce two cuts under some VAD alignments.
            clock = .352
            await stream.events([audio(first)])
            await wait_for_decode(stream)
            clock = max(.352, gap / 1000 + .16)
            await stream.events([])
            assert out == [ONSET]
            correct.assert_not_called()
            await stream.events([ONSET])
            assert out == [ONSET, ONSET]
            clock += 1.3
            await stream.events([audio(second)])
            await stream.drain()
            text, = out.words
            assert first.rstrip("。.") in text and second in text
            assert out[-1]["sequence"] == 1
            assert correct.await_count <= 1
            if correct.await_count:
                correct.assert_awaited_once_with(text)
        finally:
            await stream.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("stop", [
    "先别点删除。", "momo先别点", "稍等不要点了", "不要点击", "停手！", "停止操作",
    "Stop typing now.", "Please do not click it.", "Stop.", "まだクリックしないで",
    "もう やめ て。", "やめ て ください。", "もう押さないで。",
])
def test_desktop_withdrawal_skips_spelling_and_delay_even_after_another_action(stop, monkeypatch):
    async def exercise():
        visit, out = SimpleNamespace(revision=5), Sink()
        correct = AsyncMock(side_effect=AssertionError("Unexpected spelling request"))
        monkeypatch.setattr(dictation, "correct", correct)
        monkeypatch.setattr(dictation, "prewarm", lambda: None)
        stream = TranscriptDelivery(out.send, True, desktop_visit=lambda: visit, audio_time=lambda: 1.)
        try:
            await stream.events([ONSET, audio("点删除")])
            await wait_for_decode(stream)
            assert out == [ONSET]
            await stream.events([ONSET, audio(stop)])
            await wait_for_decode(stream)
            assert out[2]["type"] == "speech_draft" and out[2]["text"] == "点删除"
            assert out.words == [stop]
            correct.assert_not_called()
        finally:
            await stream.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("short", ["嗯。", "Yeah.", "うん。", "はい。"])
def test_a_short_answer_is_still_one_live_input(short):
    async def exercise():
        out = Sink()
        delivery = TranscriptDelivery(out.send, False, audio_time=lambda: 0)
        await delivery.events([ONSET, audio(short)])
        await wait_for_decode(delivery)
        assert out.words == [short]
        await delivery.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("question", ["今天好吗？", "How are you?", "元気ですか？"])
def test_clear_non_action_questions_do_not_pay_the_desktop_action_delay(question):
    async def exercise():
        clock, out = 0., Sink()
        visit = SimpleNamespace(revision=1)
        stream = TranscriptDelivery(out.send, False, desktop_visit=lambda: visit, audio_time=lambda: clock)
        await stream.events([ONSET, audio(question)])
        await wait_for_decode(stream)
        clock += .096
        await stream.events([])
        assert out.words == [question]
        await stream.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("revoked", ["owner", "visit", "new-visit"])
def test_late_decode_cannot_open_a_model_request_under_another_grant(revoked, monkeypatch):
    async def exercise():
        lease = ("a", "x", 1)
        scope = SimpleNamespace(revision=7) if revoked != "new-visit" else None
        out = Sink()
        correct = AsyncMock()
        monkeypatch.setattr(dictation, "correct", correct)
        monkeypatch.setattr(dictation, "prewarm", lambda: None)
        stream = TranscriptDelivery(out.send, True, desktop_visit=lambda: scope, owner=lambda: lease)
        await stream.events([ONSET, audio("play b g m")])
        await stream.pending
        if revoked == "owner":
            lease = ("b", "x", 1)
        else:
            scope = None if scope else SimpleNamespace(revision=8)
        await stream.drain()
        assert out == [ONSET]
        correct.assert_not_called()
        await stream.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("desktop", [False, True])
def test_discard_during_continuation_can_only_return_a_local_draft(desktop, monkeypatch):
    async def exercise():
        out = Sink()
        visit = SimpleNamespace(revision=8) if desktop else None
        correct = AsyncMock()
        monkeypatch.setattr(dictation, "correct", correct)
        monkeypatch.setattr(dictation, "prewarm", lambda: None)
        stream = TranscriptDelivery(out.send, True, desktop_visit=lambda: visit, audio_time=lambda: 0)
        await stream.events([ONSET, audio("Click delete."), ONSET, NOISE])
        await stream.drain()
        assert not out.words
        assert [e["type"] for e in out] == ["speech_started", "speech_started", "speech_draft", "speech_discarded"]
        assert out[2]["text"] == "Click delete."
        for item in out[2:]:
            assert item["revision" if desktop else "utterance"] == (8 if desktop else 2)
        correct.assert_not_called()
        await stream.close()

    asyncio.run(exercise())


@pytest.mark.parametrize("event", ["cut", "noise", "raw"])
def test_final_without_a_fresh_onset_cannot_steal_a_pending_spelling_job(monkeypatch, event):
    """A long VAD region can yield another cut without toggling is_speech."""
    async def exercise():
        out, started, release = Sink(), asyncio.Event(), asyncio.Event()
        calls = []
        async def spell(text):
            calls.append(text)
            started.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                pass
            return "stale provider result"

        monkeypatch.setattr(dictation, "correct", spell)
        stream = TranscriptDelivery(out.send, True)
        try:
            await stream.events([ONSET, audio("Open the")])
            await stream.pending
            await stream._advance(force=True)
            await asyncio.wait_for(started.wait(), 1)
            final = {"cut":audio("red folder"), "noise":NOISE,
                     "raw":{"type":"transcript", "text":"blue folder"}}[event]
            await stream.events([final])
            release.set()
            await asyncio.wait_for(stream.drain(), 2)
            assert calls == ["Open the"]
            if event == "noise":
                assert not out.words
                assert [v["text"] for v in out if v["type"] == "speech_draft"] == ["Open the"]
            else:
                assert out.words == ["Open the " + ("red folder" if event == "cut" else "blue folder")]
        finally:
            release.set()
            await stream.close()

    asyncio.run(exercise())


def test_finalize_without_a_matching_cut_retires_the_onset_without_publishing_a_command():
    async def exercise():
        out = Sink()
        stream = TranscriptDelivery(out.send, False, audio_time=lambda: 0)
        await stream.events([ONSET, audio("press send"), ONSET])
        await stream.finalize()
        await stream.drain()
        assert [e["type"] for e in out] == [
            "speech_started", "speech_started", "speech_draft", "speech_discarded", "finalized"]
        assert out[2]["text"] == "press send"
        assert not out.words
        await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("text", [
    "Hey Alex, please open the door.", "hey alex, come here.", "Hi Dr. Smith, nice to see you.", "OK Google, turn up the volume",
    "Alexa，play some music", "嘿，Siri，帮我发消息。", "小爱同学，打开设置。",
    "お母さん、ちょっと来て。", "ねえ、ミナさん、手伝って。", "妈妈，你帮我看看。", "喂，爸爸，等我一下。",
])
def test_clear_other_addressee_never_leaves_the_microphone(monkeypatch, text):
    async def exercise():
        out = Sink()
        correct = AsyncMock(side_effect=lambda t: t)
        monkeypatch.setattr(dictation, "correct", correct)
        stream = TranscriptDelivery(out.send, True)
        try:
            await stream.events([ONSET, audio(text)])
            await stream.drain()
            assert not out.words
            assert [e["type"] for e in out] == ["speech_started", "speech_draft", "speech_discarded"]
            assert out[1]["text"] == text
            assert out[1]["utterance"] == out[-1]["utterance"] == 1
            correct.assert_not_called()
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("text", [
    "Hey momo, open my diary.", "Alexa is a name.", "Hey, can you check this?",
    "妈妈说，让我们回家。", "你知道 Siri 吗？", "嘿，momo，帮我看看。",
    "ねえ、モモさん、続けて。", "お母さんの誕生日はいつ？",
    "嗯。", "嗯，继续。", "No.", "Stop.", "違う、待って。", "Siri 是什么？",
])
def test_addressing_the_companion_or_discussing_a_name_still_delivers(text):
    async def exercise():
        out = Sink()
        stream = TranscriptDelivery(out.send, False)
        try:
            await stream.events([ONSET, audio(text)])
            await stream.drain()
            assert out.words == [text]
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("parts", [
    ["点一下删除按钮", "不对。"],
    ["click delete", "no, wait"],
    ["削除ボタンを押して。", "違う、まだ 幼さ な いで。"],
    ["削除ボタンを押して 違う まだ 幼さ な いで。"],
    ["点击删除按钮。不是，我刚才说错了。"],
])
def test_unresolved_withdrawal_cannot_be_submitted_as_desktop_work(monkeypatch, parts):
    async def exercise():
        out = Sink()
        visit = SimpleNamespace(revision=12)
        monkeypatch.setattr(dictation, "prewarm", lambda: None)
        spell = AsyncMock(side_effect=lambda text:text)
        monkeypatch.setattr(dictation, "correct", spell)
        stream = TranscriptDelivery(out.send, True, desktop_visit=lambda: visit)
        try:
            await stream.events([entry for text in parts for entry in (ONSET,audio(text))])
            await stream.drain()
            assert not out.words
            drafts = [t["text"] for t in out if t["type"] == "speech_draft"]
            assert all(any(part in draft for draft in drafts) for part in parts)
            assert out[-1]["type"] == "speech_discarded"
            spell.assert_not_called()
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("tag", ["<|BGM|>", "<|Sing|>", "<|Applause|>", "<|Cough|>", "<|nospeech|>"])
@pytest.mark.parametrize("is_preview", [False, True])
def test_non_speech_event_is_not_a_live_turn_even_when_it_has_words(tag, is_preview, monkeypatch):
    import numpy as np

    async def exercise():
        out = Sink()
        decoded = []
        result = SimpleNamespace(text="play b g m", event=tag)

        def receive(data):
            decoded.append(data)
            return result

        engine = SimpleNamespace(
            create_stream=lambda: SimpleNamespace(accept_waveform=lambda *_: None, result=result),
            decode_stream=receive,
        )
        monkeypatch.setattr(asr, "_recognizer", lambda *_: engine)
        monkeypatch.setattr(asr, "_vad", lambda **kw: object())
        monkeypatch.setattr(asr, "_verify_models", lambda: None)
        monkeypatch.setattr(asr, "ready", lambda: True)
        correct = AsyncMock(side_effect=lambda t:t)
        monkeypatch.setattr(dictation, "correct", correct)
        live = asr.AsrSession("zh", microphone=True)
        recording = asr.AsrSession("zh")
        pcm = np.full(16000, .05,dtype="f")
        stream = TranscriptDelivery(out.send, True)
        try:
            await stream.events([ONSET])
            if is_preview:
                await stream.events([asr.SpeechSegment(live, pcm, preview=True)])
                await asyncio.wait_for(stream._preview[1], 2)
                assert out == [ONSET]
            await stream.events([asr.SpeechSegment(live, pcm.copy())])
            await stream.drain()
            assert len(decoded) == 1
            assert out.words == []
            assert out[1] == {"type":"speech_draft", "text":result.text,"sequence":1,"utterance":1}
            assert out[2] == {"type":"speech_discarded","utterance":1}
            correct.assert_not_called()
            # The complete-file IM path is deliberately independent.
            assert recording._transcribe(pcm) == result.text
        finally:
            await stream.close()
            recording.close()
            live.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("text", [
    "Hey listen, can we talk?", "Hey thanks, it worked!", "Hey again, how are you?",
    "Hey Listen, I meant something else", "Hey Thanks, I love it!", "Hey Again, how are you?",
    "Hey wait, stop!", "Hey Stop, do not click", "Hey momo, stop typing now.",
    "Hey please, wait for me.", "Hey There, can you read this?", "Hi everyone, good evening.",
    "Hey I, um, was going to ask you something.", "Hey Alex is the name I picked.",
    "Hey momo, tell Alex to stop.",
    "Hey but, don't press it.", "Hey wow, good job.", "「ミナさん、やめて」を読んで。",
])
def test_a_greeting_does_not_turn_an_arbitrary_english_word_into_a_name(text):
    async def exercise():
        out = Sink()
        stream = TranscriptDelivery(out.send, False)
        try:
            await stream.events([ONSET, audio(text)])
            await stream.drain()
            assert out.words == [text]
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("first,second", [
    ("Do not.", "Click."), ("不要。", "点击。"), ("絶対に。", "押さないで。"),
    ("削除を押して。", "もう やめて。"), ("先。", "别点删除。"),
])
def test_withdrawal_across_a_cut_uses_the_whole_phrase_for_timing(first, second, monkeypatch):
    async def exercise():
        out = Sink()
        clock = 1.
        visit = SimpleNamespace(revision=12)
        monkeypatch.setattr(dictation, "prewarm", lambda: None)
        spell = AsyncMock(side_effect=lambda text:text)
        monkeypatch.setattr(dictation, "correct", spell)
        stream = TranscriptDelivery(out.send, True, desktop_visit=lambda:visit, audio_time=lambda:clock)
        try:
            await stream.events([ONSET, audio(first)])
            await wait_for_decode(stream)
            await stream.events([ONSET, audio(second)])
            await wait_for_decode(stream)
            assert len(out.words) == 1
            spell.assert_not_called()
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("phrase", [
    "Do not, click.", "Don't, press that.", "Please do not. Click it!", "No, do NOT, click.",
    "不要，点击。", "请先不要。点确定！", "别，再点了。", "不要再，按发送。",
    "まだ、押さないで。", "絶対に、クリックしないで。",
])
def test_punctuation_inside_a_stop_never_causes_extra_spelling_or_wait(monkeypatch, phrase):
    async def exercise():
        out = Sink()
        spell = AsyncMock(side_effect=lambda s:s)
        monkeypatch.setattr(dictation, "correct", spell)
        monkeypatch.setattr(dictation, "prewarm", lambda: None)
        visit = SimpleNamespace(revision=9)
        stream = TranscriptDelivery(out.send, True, desktop_visit=lambda:visit, audio_time=lambda:0)
        try:
            await stream.events([ONSET,audio(phrase)])
            await wait_for_decode(stream)
            assert out.words == [phrase]
            spell.assert_not_called()
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("parts", [
    ["Don't", "stop."], ["Please do not.", "Stop clicking."], ["不要。", "停手。"],
    ["请把“往前，", "停，", "再往后”输入。"], ["He said,", "stop.", "What does that mean?"],
    ["入力欄に「前へ、", "やめて、", "進む」と書いて。"],
])
def test_negating_or_quoting_stop_survives_a_vad_boundary(parts, monkeypatch):
    async def exercise():
        out = Sink()
        visit = SimpleNamespace(revision=14)
        stream = TranscriptDelivery(out.send, False, desktop_visit=lambda:visit, audio_time=lambda:0)
        try:
            for text in parts:
                await stream.events([ONSET,audio(text)])
                await wait_for_decode(stream)
            await stream.drain()
            assert not [e for e in out if e["type"] == "speech_draft"]
            assert len(out.words) == 1
            for part in parts:
                assert part.rstrip(".。") in out.words[0]
        finally:
            await stream.close()
    asyncio.run(exercise())
