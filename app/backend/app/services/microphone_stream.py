"""Keep microphone onset and stop responsive while spelling one final segment."""

from __future__ import annotations

import asyncio

from . import dictation


class TranscriptDelivery:
    def __init__(self, send, active: bool):
        self.send = send
        self.active = active
        self.pending: asyncio.Task | None = None
        self.original = ""
        self.sequence = 0

    async def drain(self, *, fallback=False):
        if not self.pending:
            return
        job = self.pending
        if fallback and not job.done():
            job.cancel()
        # Correction never writes to the socket. This coroutine is the
        # single owner of each final result including fallback and timeout.
        (result,) = await asyncio.gather(job, return_exceptions=True)
        self.pending = None
        original, self.original = self.original, ""
        await self._emit(result if isinstance(result, str) and result.strip() else original)

    async def _emit(self, text: str):
        self.sequence += 1
        await self.send({"type": "transcript", "text": text, "sequence": self.sequence})

    async def events(self, events):
        for event in events:
            if event["type"] == "transcript":
                text = event.get("text", "")
                if not text.strip():
                    continue
                await self.drain(fallback=True)
                if self.active:
                    self.original = text
                    self.pending = asyncio.create_task(dictation.correct(text))
                else:
                    await self._emit(text)
            else:
                # Do not deliver a delayed old segment in the middle of a new one.
                if event["type"] == "speech_started":
                    await self.drain(fallback=True)
                await self.send(event)

    async def receive(self, read):
        if not self.pending:
            return await read()
        incoming = asyncio.create_task(read())
        try:
            done, _ = await asyncio.wait((incoming, self.pending), return_when=asyncio.FIRST_COMPLETED)
            if self.pending in done:
                if incoming in done and incoming.result().get("type") == "websocket.disconnect":
                    return incoming.result()
                await self.drain()
            return await incoming
        finally:
            if not incoming.done():
                incoming.cancel()
                await asyncio.gather(incoming, return_exceptions=True)

    async def close(self):
        if self.pending:
            self.pending.cancel()
            await asyncio.gather(self.pending, return_exceptions=True)
            self.pending = None
