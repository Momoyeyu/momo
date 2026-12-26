"""Keep microphone onset and stop responsive while spelling one final segment."""

from __future__ import annotations

import asyncio
from collections import deque

from . import dictation
from .asr import SpeechSegment


class TranscriptDelivery:
    def __init__(self, send, active: bool):
        self.send = send
        self.active = active
        self.pending: asyncio.Task[str] | None = None
        self.waiting: deque[SpeechSegment] = deque()
        self.original = ""
        self.sequence = 0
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

    async def _interrupt(self):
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

    async def _recognize(self, segment):
        text = (await asyncio.to_thread(segment.recognize)).strip()
        if not text or self.pending is not asyncio.current_task():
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
                # A large packet or flush may finish several fragments of a
                # single utterance. Only a real onset supersedes pending audio.
                self.waiting.append(event)
                self._advance()
            elif event["type"] == "transcript":
                text = event.get("text", "")
                if not text.strip():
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
                await self.send(event)

    async def receive(self, read):
        if not self.pending:
            return await read()
        incoming = asyncio.create_task(read())
        try:
            while self.pending and not incoming.done():
                done, _ = await asyncio.wait(
                    (incoming, self.pending), return_when=asyncio.FIRST_COMPLETED
                )
                if incoming in done and incoming.result().get("type") == "websocket.disconnect":
                    return incoming.result()
                if self.pending in done:
                    await self._finish_one()
                    self._advance()
            return await incoming
        finally:
            if not incoming.done():
                incoming.cancel()
                await asyncio.gather(incoming, return_exceptions=True)

    async def close(self):
        self.waiting.clear()
        if self.pending:
            self._retire(self.pending)
            self.pending = None
            self.original = ""
        if self.retiring:
            # Dispatch cancellation once. Never wait for network or inference.
            await asyncio.sleep(0)
