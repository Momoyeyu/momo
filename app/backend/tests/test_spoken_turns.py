"""One microphone turn can span several Silero cuts. All samples are synthetic."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from app.services import asr, dictation
from app.services.microphone_stream import TranscriptDelivery

ONSET = {"type": "speech_started"}
NOISE = {"type": "speech_discarded"}


def audio(text, *, preview=False, source=None):
    voice = source or SimpleNamespace(_transcribe=lambda data: data.decode())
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
        voice = SimpleNamespace(_transcribe=decode)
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
