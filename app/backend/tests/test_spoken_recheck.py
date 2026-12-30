"""A second local listen may confirm withdrawal only. No provider or device."""
import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import numpy as np
import pytest

from app.services import asr, dictation
from app.services.microphone_stream import TranscriptDelivery

ONSET = {"type":"speech_started"}


def segment(voice):
    voiced = np.sin(np.arange(5600, dtype="f") * .11) * .18
    return asr.SpeechSegment(voice, np.pad(voiced, (5800, 6300)))


@pytest.mark.parametrize("case", ["together", "separate", "repair"])
def test_second_listen_can_only_supply_a_matched_stop_draft(monkeypatch, case):
    async def exercise():
        if case == "repair":
            words = ["削除ボタンを押して。", "違う、まだ 幼さ な いで。"]
            verified = "削除 ボタン を 押 して 違う まだ 押さ な いで。"
            stop = "まだ押さないで"
        else:
            words = ["絶対 に 幼 な いで。"] if case == "together" else ["絶対に。", "幼さ な いで。"]
            verified, stop = "絶対 に 押さな いで。", "絶対に押さないで"
        calls, sent = [], []

        def heard(samples):
            calls.append(samples)
            return asr.Recognition(words[len(calls)-1] if len(calls) <= len(words) else verified)

        async def send(item):
            sent.append(item)

        visit = SimpleNamespace(revision=77)
        spell = AsyncMock()
        monkeypatch.setattr(dictation,"correct",spell)
        monkeypatch.setattr(dictation, "prewarm", lambda:None)
        stream = TranscriptDelivery(send, True, desktop_visit=lambda:visit, audio_time=lambda:0)
        voice = SimpleNamespace(_decode=heard)
        try:
            for _ in words:
                await stream.events([ONSET,segment(voice)])
                await stream.pending
                await stream.events([])
            await stream.drain()
            assert len(calls) == len(words) + 1
            assert len(calls[-1]) < 16000 * 2
            assert not any(e["type"]=="transcript" for e in sent)
            drafts = [item["text"] for item in sent if item["type"] == "speech_draft"]
            assert drafts == ([words[0], stop] if case == "repair" else [stop])
            assert sent[-2]["type"] == "speech_draft" and sent[-2]["text"] == stop
            assert sent[-2]["revision"] == 77
            assert sent[-1]["type"] == "speech_discarded"
            spell.assert_not_called()
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("alternative", [
    "絶対に押して。", "絶対に触らないで。続けて。", "本当は押さないで。", "絶対に押さないで、それを削除。",
    "「絶対に押さないで」", "", "絶対に構わないで。", "例外",
])
def test_another_command_or_failed_recheck_cannot_replace_the_input(monkeypatch, alternative):
    async def exercise():
        calls, sent = [], []
        original = "絶対に幼さないで。"
        def decode(audio):
            calls.append(audio)
            if len(calls) > 1 and alternative == "例外":
                raise asr.AsrError("local recheck unavailable")
            return asr.Recognition(original if len(calls) == 1 else alternative)
        visit = SimpleNamespace(revision=3)
        async def send(data):
            sent.append(data)
        stream = TranscriptDelivery(send, False, desktop_visit=lambda:visit)
        try:
            await stream.events([ONSET, segment(SimpleNamespace(_decode=decode))])
            await stream.drain()
            assert len(calls) == 2
            assert [e["text"] for e in sent if e.get("text")] == [original]
            assert not any(e["type"]=="transcript" for e in sent)
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("text", [
    "もうやめて。", "まだクリックしないで。", "『絶対に書かないで』と入力して。", "Do not click.",
    "今日は元気ですか。", "Do not stop.", "押して。", "もう起きないでいいですか。", "停止操作。", "泣かないで。", "まだ帰らないで。", "今は泣かないで。", "まだ行かないで。",
])
def test_explicit_stop_normal_statement_and_quotation_do_not_pay_for_redecoding(text):
    async def exercise():
        sent, calls = [], []
        async def send(data):
            sent.append(data)
        def decode(audio):
            calls.append(audio)
            return asr.Recognition(text)
        visit = SimpleNamespace(revision=5)
        stream = TranscriptDelivery(send, False, desktop_visit=lambda:visit)
        try:
            await stream.events([ONSET,segment(SimpleNamespace(_decode=decode))])
            await stream.drain()
            assert [e["text"] for e in sent if e["type"] == "transcript"] == [text]
            assert len(calls) == 1
        finally:
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("reason", ["different-owner", "different-visit", "close", "retiring", "next-onset"])
def test_retired_local_recheck_has_no_new_authority(monkeypatch, reason):
    async def exercise():
        owner, visit = "first", SimpleNamespace(revision=2)
        sent = []
        async def send(data):
            sent.append(data)
        begun, release = asyncio.Event(), asyncio.Event()
        loop = asyncio.get_running_loop()
        import threading
        gate = threading.Event()
        voice = SimpleNamespace(_decode=lambda pcm: asr.Recognition("絶対に幼さないで。"))
        def later(_cut, _previous):
            loop.call_soon_threadsafe(begun.set)
            assert gate.wait(3)
            loop.call_soon_threadsafe(release.set)
            return asr.Recognition("絶対に押さないで。")

        monkeypatch.setattr(asr.SpeechSegment, "check_withdrawal", later)
        stream = TranscriptDelivery(send, False, desktop_visit=lambda:visit, owner=lambda:owner)
        try:
            await stream.events([ONSET,segment(voice)])
            await asyncio.wait_for(begun.wait(), 1)
            if reason == "different-owner":
                owner = "second"
            if reason == "different-visit":
                visit = SimpleNamespace(revision=3)
            if reason == "close":
                await stream.close()
            if reason == "retiring":
                visit = None
                await stream.events([])
                visit = SimpleNamespace(revision=2)
            if reason == "next-onset":
                await stream.events([ONSET])
            gate.set()
            await asyncio.wait_for(release.wait(), 1)
            await stream.drain()
            assert sent == [ONSET] * (2 if reason == "next-onset" else 1)
            assert not stream._preceding
        finally:
            gate.set()
            await stream.close()
    asyncio.run(exercise())


@pytest.mark.parametrize("tag", ["<|Speech_Noise|>", "<|Speech|>", "", "<|New|>"])
def test_tag_only_guard_preserves_speech_and_unrecognized_labels(tag):
    assert not asr.Recognition("嗯。",tag).background


def test_recheck_leaves_a_busy_recognizer_to_live_input(monkeypatch):
    class Occupied:
        def acquire(self, *, blocking):
            assert not blocking
            return False

    async def exercise():
        visit = SimpleNamespace(revision=18)
        delivered = []
        def decode(_samples):
            return asr.Recognition("まだ 幼さ な いで。")
        async def send(message):
            delivered.append(message)
        monkeypatch.setattr(asr, "_rec_lock", Occupied())
        stream = TranscriptDelivery(send,False,desktop_visit=lambda:visit)
        try:
            await stream.events([ONSET,segment(SimpleNamespace(_decode=decode))])
            await stream.drain()
            assert [e["type"] for e in delivered] == ["speech_started","speech_draft","speech_discarded"]
            assert delivered[1]["text"] == "まだ 幼さ な いで。"
            assert stream._preceding is None
        finally:
            await stream.close()
    asyncio.run(exercise())
