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
    def __init__(self, send, active: bool, *, desktop_visit=lambda: None, phone_busy=lambda: False):
        self.send = send
        self.active = active
        self._desktop_visit = desktop_visit
        self._phone_busy = phone_busy
        self._priority = False
        self._visit = None
        self._drafts = 0
        self._warm: asyncio.Task | None = None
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
        self._drafts = 0

    def _current(self):
        return self._visit is None or self._visit == self._desktop_visit()

    async def _onset(self, event):
        visit = self._desktop_visit()
        if self._visit is not None and visit != self._visit:
            # A new lease must not inherit private text or a queued command.
            self._discard()
        self._visit = visit
        self._priority = visit is not None and not self._phone_busy()
        if not self._priority:
            await self._interrupt()
            await self._acknowledge()
            await self.send(event)
            return
        # A second command can start before the first spelling result. Give
        # control back immediately. Already completed audio is still useful
        # as an editable draft, never as a new instruction for the model.
        self._forget_preview()
        self._drafts = len(self.waiting) + int(self.pending is not None)
        await self.send(event)
        if self.active and self._warm is None:
            # Cold dictionary import can consume the entire spelling budget.
            # Only prepare local data, after notifying the player of onset.
            self._warm = asyncio.create_task(asyncio.to_thread(dictation.prewarm))
        if self.original:
            await self._finish_one(fallback=True)
            self._advance()
        await self._acknowledge()

    async def _finish_one(self, *, fallback=False):
        if not self.pending:
            return
        job = self.pending
        draft = self._drafts > 0
        if fallback and not job.done():
            self._retire(job)
            result = None
        else:
            (result,) = await asyncio.gather(job, return_exceptions=True)
            if self.pending is not job:
                return
        if draft:
            self._drafts -= 1
        self.pending = None
        original, self.original = self.original, ""
        if isinstance(result, Exception) and not original:
            raise result
        text = result if isinstance(result, str) and result.strip() else original
        if text:
            await self._emit(text, draft=draft)
        elif not draft and not self.waiting:
            await self._discarded()

    async def _decode(self, segment):
        # Never trust the preview endpoint to decide what the player said.
        # Reuse only a byte-identical slice of this same speaking turn.
        if self._preview:
            draft, job = self._preview
            if draft.session is segment.session and memoryview(draft.audio).cast("B") == memoryview(
                segment.audio
            ).cast("B"):
                self._preview = None
                # An empty or punctuation-only guess carries no evidence of
                # speech. Always give the final recording its own decode.
                with suppress(RuntimeError, ValueError):
                    text = await job
                    if _has_speech(text):
                        return text
            self._forget_preview()
        return await asyncio.to_thread(segment.recognize)

    async def _recognize(self, segment):
        text = (await self._decode(segment)).strip()
        if not _has_speech(text) or self.pending is not asyncio.current_task() or not self._current():
            return ""
        self.original = text
        if self.active and not self._drafts and len(self.retiring) < 2:
            return await dictation.correct(text)
        return text

    async def _emit(self, text: str, *, draft=False):
        if not self._current() or (draft and not self._visit):
            return
        self.sequence += 1
        if draft:
            await self.send({"type": "speech_draft", "text": text, "sequence": self.sequence,
                             "revision": self._visit.revision})
        else:
            await self.send({"type": "transcript", "text": text, "sequence": self.sequence})

    async def _discarded(self):
        if self._priority and self._current():
            await self.send({"type": "speech_discarded", "revision": self._visit.revision})

    async def events(self, events):
        for index, event in enumerate(events):
            if isinstance(event, SpeechSegment):
                if event.preview:
                    # A startup backlog can carry both endpoints together.
                    # Only the last event in a batch can benefit from a head start.
                    if index + 1 < len(events):
                        continue
                    if not self.pending and (not self._preview or self._preview[1].done()):
                        self._forget_preview()
                        self._preview = (event, asyncio.create_task(asyncio.to_thread(event.recognize)))
                    continue
                # A large packet or flush may finish several fragments of a
                # single utterance. Only a real onset supersedes pending audio.
                self.waiting.append(event)
                self._advance()
            elif event["type"] == "transcript":
                if not self._current():
                    self._discard()
                    continue
                text = event.get("text", "")
                if not _has_speech(text):
                    await self._discarded()
                    continue
                await self._interrupt()
                if self.active and len(self.retiring) < 2:
                    self.original = text
                    self.pending = asyncio.create_task(dictation.correct(text))
                else:
                    await self._emit(text)
            elif event["type"] == "speech_started":
                await self._onset(event)
            elif event["type"] == "speech_discarded":
                self._forget_preview()
                await self._discarded()
            else:
                await self.send(event)
        if self._priority and self.pending and self.pending.done():
            await self._finish_one()
            self._advance()
            await self._acknowledge()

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
                # Stop first. Also detect an overlapping desktop onset in a
                # simultaneous audio packet before publishing earlier work.
                if incoming in done and (self._priority or not incoming.result().get("bytes")):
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

    def _discard(self):
        self._forget_preview()
        self.waiting.clear()
        self._drafts = 0
        if self.pending:
            self._retire(self.pending)
            self.pending = None
            self.original = ""

    async def close(self):
        self._finalizing = False
        self._discard()
        if self._warm is not None:
            self._retire(self._warm)
            self._warm = None
        if self.retiring:
            # Dispatch cancellation once. Never wait for network or inference.
            await asyncio.sleep(0)
