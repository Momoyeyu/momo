"""Keep microphone onset and stop responsive while spelling one final segment."""

from __future__ import annotations

import asyncio
import unicodedata
from collections import deque
from contextlib import suppress

from . import dictation
from .asr import SpeechSegment


def _has_speech(text: str) -> bool:
    # A noisy endpoint can decode to a lone full stop. A single syllable,
    # a number, or a spoken symbol can still be a complete response.
    return any(not char.isspace() and not unicodedata.category(char).startswith(("P", "C")) for char in text)


class TranscriptDelivery:
    def __init__(self, send, active: bool):
        self.send = send
        self.active = active
        self.pending: asyncio.Task[str] | None = None
        self.waiting: deque[SpeechSegment] = deque()
        self._preview: tuple[SpeechSegment, asyncio.Task[str]] | None = None
        self.original = ""
        self.sequence = 0
        self._finalizing = False
        self.retiring: set[asyncio.Task] = set()

    def _retire(self, job: asyncio.Task) -> None:
        # Do not join a remote provider on the hot path. A retired task has
        # no reference to send(), even if it suppresses cancellation.
        self.retiring.add(job)
        job.cancel()

        def forget(done):
            self.retiring.discard(done)
            if not done.cancelled():
                done.exception()

        job.add_done_callback(forget)

    def _advance(self):
        if self.waiting and self.pending is None:
            self.pending = asyncio.create_task(self._recognize(self.waiting.popleft()))

    async def drain(self):
        """Finalize waits for all complete segments, in VAD order."""
        while self.pending:
            await self._finish_one()
            self._advance()
        self._forget_preview()

    def _forget_preview(self):
        if self._preview:
            self._retire(self._preview[1])
            self._preview = None

    async def _interrupt(self):
        self._forget_preview()
        self.waiting.clear()
        await self._finish_one(fallback=True)

    async def _finish_one(self, *, fallback=False):
        if not self.pending:
            return
        job = self.pending
        if fallback and not job.done():
            self.pending = None
            original, self.original = self.original, ""
            self._retire(job)
            if original:
                await self._emit(original)
            return
        (result,) = await asyncio.gather(job, return_exceptions=True)
        if self.pending is not job:
            return
        self.pending = None
        original, self.original = self.original, ""
        if isinstance(result, Exception) and not original:
            raise result
        text = result if isinstance(result, str) and result.strip() else original
        if text:
            await self._emit(text)

    async def _decode(self, segment):
        # Never trust the preview endpoint to decide what the player said.
        # Reuse only a byte-identical slice of this same speaking turn.
        if self._preview:
            draft, job = self._preview
            if draft.session is segment.session and memoryview(draft.audio).cast("B") == memoryview(
                segment.audio
            ).cast("B"):
                self._preview = None
                # A failed preview may be retried with the authoritative audio.
                with suppress(RuntimeError, ValueError):
                    return await job
            self._forget_preview()
        return await asyncio.to_thread(segment.recognize)

    async def _recognize(self, segment):
        text = (await self._decode(segment)).strip()
        if not _has_speech(text) or self.pending is not asyncio.current_task():
            return ""
        self.original = text
        if self.active and len(self.retiring) < 2:
            return await dictation.correct(text)
        return text

    async def _emit(self, text: str):
        self.sequence += 1
        await self.send({"type": "transcript", "text": text, "sequence": self.sequence})

    async def events(self, events):
        for event in events:
            if isinstance(event, SpeechSegment):
                if event.preview:
                    if not self.pending and (not self._preview or self._preview[1].done()):
                        self._forget_preview()
                        self._preview = (event, asyncio.create_task(asyncio.to_thread(event.recognize)))
                    continue
                # A large packet or flush may finish several fragments of a
                # single utterance. Only a real onset supersedes pending audio.
                self.waiting.append(event)
                self._advance()
            elif event["type"] == "transcript":
                text = event.get("text", "")
                if not _has_speech(text):
                    continue
                await self._interrupt()
                if self.active and len(self.retiring) < 2:
                    self.original = text
                    self.pending = asyncio.create_task(dictation.correct(text))
                else:
                    await self._emit(text)
            else:
                # Do not deliver a delayed old segment in the middle of a new one.
                if event["type"] == "speech_started":
                    await self._interrupt()
                    await self._acknowledge()
                await self.send(event)

    async def finalize(self):
        # Continue receiving while inference drains. A closed port must
        # cancel work even if a provider never acknowledges cancellation.
        self._finalizing = True
        await self._acknowledge()

    async def _acknowledge(self):
        if self._finalizing and not self.pending:
            self._finalizing = False
            self._forget_preview()
            await self.send({"type": "finalized"})

    async def receive(self, read):
        if not self.pending:
            return await read()
        incoming = asyncio.create_task(read())
        try:
            while self.pending and not incoming.done():
                done, _ = await asyncio.wait(
                    (incoming, self.pending), return_when=asyncio.FIRST_COMPLETED
                )
                # A ready cancellation always takes precedence over worker output.
                if incoming in done and not incoming.result().get("bytes"):
                    return incoming.result()
                if self.pending in done:
                    await self._finish_one()
                    self._advance()
                    await self._acknowledge()
            return await incoming
        finally:
            if not incoming.done():
                incoming.cancel()
                await asyncio.gather(incoming, return_exceptions=True)

    async def close(self):
        self._finalizing = False
        self._forget_preview()
        self.waiting.clear()
        if self.pending:
            self._retire(self.pending)
            self.pending = None
            self.original = ""
        if self.retiring:
            # Dispatch cancellation once. Never wait for network or inference.
            await asyncio.sleep(0)
