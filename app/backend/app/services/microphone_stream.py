"""Join confirmed microphone segments before giving a turn to chat.

Only the connection's reader can publish. Workers return local recognition or
spelling results and never own a socket. Onset and cancellation take priority.
"""
from __future__ import annotations

import asyncio
import unicodedata
from collections import deque
from contextlib import suppress
from dataclasses import dataclass

from . import dictation, speech_turn
from .asr import SAMPLE_RATE, AsrError, Recognition, SpeechSegment


def _has_speech(text: str) -> bool:
    return any(not c.isspace() and not unicodedata.category(c).startswith(("P", "C")) for c in text)


@dataclass
class _Cut:
    segment: SpeechSegment | str
    end: float
    preview: asyncio.Task[Recognition] | None
    uncertain: bool = False
    withdrawal: str | None = None


class TranscriptDelivery:
    MAX_CUTS = 24
    MAX_TEXT = 4096

    def __init__(self, send, active: bool, *, desktop_visit=lambda: None, phone_busy=lambda: False,
                 owner=lambda: None, audio_time=None):
        self.send = send
        self.active = active
        self._desktop_visit = desktop_visit
        self._phone_busy = phone_busy
        self._owner = owner
        self._connection = owner()
        self._audio_time = audio_time
        self._visit = None
        self._priority = False
        self._warm: asyncio.Task | None = None
        self._preview: tuple[SpeechSegment, asyncio.Task[Recognition]] | None = None
        self._cuts: deque[_Cut] = deque()
        self._recognizing: asyncio.Task[Recognition] | None = None
        self._spelling: asyncio.Task[str] | None = None
        self._parts: list[str] = []
        self._preceding: SpeechSegment | None = None
        self._onsets = 0
        self._speaking = False
        self._interrupted = False
        self._finalizing = False
        self._corrected = False
        self._deadline: float | None = None
        self._closed = False
        self.sequence = 0
        self.retiring: set[asyncio.Task] = set()

    @property
    def pending(self):
        return self._recognizing or self._spelling

    def _now(self):
        return self._audio_time() if self._audio_time else asyncio.get_running_loop().time()

    def _current(self):
        return not self._closed and self._connection == self._owner() and self._visit == self._desktop_visit()

    def _retire(self, job: asyncio.Task) -> None:
        self.retiring.add(job)
        job.cancel()

        def forget(done):
            self.retiring.discard(done)
            if not done.cancelled():
                done.exception()

        job.add_done_callback(forget)

    def _forget_preview(self):
        if self._preview:
            self._retire(self._preview[1])
            self._preview = None

    def _take_preview(self, segment):
        # Transfer ownership to this exact cut before scheduling any new
        # work. A later onset must not cancel a confirmed decode in flight.
        if self._preview:
            draft, job = self._preview
            if draft.session is segment.session and memoryview(draft.audio).cast("B") == memoryview(
                segment.audio
            ).cast("B"):
                self._preview = None
                return job
            self._forget_preview()
        return None

    async def _recognize(self, cut: _Cut) -> Recognition:
        if isinstance(cut.segment, str):
            return Recognition(cut.segment)
        if cut.preview is not None:
            with suppress(RuntimeError, ValueError):
                result = await cut.preview
                if _has_speech(result.text):
                    return result
        return await asyncio.to_thread(cut.segment.recognize)

    async def _decode(self, cut: _Cut) -> Recognition:
        result = await self._recognize(cut)
        if not self._visit or self._interrupted or result.background or not self._current():
            return result
        if not isinstance(cut.segment, SpeechSegment) or len(self._parts) > 1:
            return result
        lead = speech_turn.negative_lead(speech_turn.join_parts([*self._parts, result.text]))
        if not lead:
            return result
        # An uncertain negative can only lead to a local draft. A matched
        # stop goes through the existing local withdrawal parser, never chat.
        cut.uncertain = True
        if not self._speaking and len(self._cuts) == 1 and (self._preceding or not self._parts):
            with suppress(RuntimeError, ValueError):
                candidate = await asyncio.to_thread(cut.segment.check_withdrawal, self._preceding)
                if candidate and not candidate.background:
                    cut.withdrawal = speech_turn.confirmed_stop(lead, candidate.text)
        return result

    def _decode_next(self):
        if self._cuts and not self.pending:
            self._recognizing = asyncio.create_task(self._decode(self._cuts[0]))

    def _extend(self):
        # VAD can flush a second cut without emitting a second onset.
        # A spelling response can never stand in for a recognition result.
        self._deadline = None
        if self._spelling:
            self._retire(self._spelling)
            self._spelling = None

    def _unresolved(self):
        self._extend()
        self._forget_preview()
        self._speaking = False
        self._interrupted = True
        if not self._cuts:
            self._deadline = self._now()

    def _reset(self):
        self._preceding = None
        self._parts.clear()
        self._deadline = None
        self._corrected = False
        self._interrupted = False

    def _discard(self):
        self._forget_preview()
        for cut in self._cuts:
            if cut.preview:
                self._retire(cut.preview)
        self._cuts.clear()
        self._extend()
        if self._recognizing:
            self._retire(self._recognizing)
            self._recognizing = None
        self._speaking = False
        self._reset()

    async def _emit(self, text, *, draft=False):
        if not text or not self._current():
            return
        self.sequence += 1
        data = {"type": "speech_draft" if draft else "transcript", "text": text, "sequence": self.sequence}
        if self._onsets:
            data["utterance"] = self._onsets
        if draft and self._visit is not None:
            data["revision"] = self._visit.revision
        await self.send(data)

    async def _discarded(self):
        if self._onsets and self._current():
            event = {"type": "speech_discarded"}
            if self._visit is not None:
                event["revision"] = self._visit.revision
            event["utterance"] = self._onsets
            await self.send(event)

    async def _onset(self, event):
        visit = self._desktop_visit()
        if self._connection != self._owner():
            self._discard()
            return
        if self._visit != visit:
            self._discard()
        self._visit = visit
        self._priority = visit is not None and not self._phone_busy()
        self._forget_preview()
        self._onsets += 1
        self._extend()
        self._speaking = True
        await self.send(event)
        if self._priority and self.active and self._warm is None:
            self._warm = asyncio.create_task(asyncio.to_thread(dictation.prewarm))

    async def _collect(self, cut: _Cut, result: Recognition):
        text = result.text.strip()
        # A single bounded microphone segment, retired on any decision,
        # scope change, retraction, new cut or microphone close.
        self._preceding = None
        if result.background or cut.uncertain:
            self._interrupted = True
        if not _has_speech(text):
            # Noise after a command is not proof the player wants to run it.
            self._interrupted = True
        else:
            previous = speech_turn.join_parts(self._parts)
            if cut.withdrawal:
                # The successful recheck already includes the adverb from
                # a cut like "absolutely | do not click". Do not hold it twice.
                if previous and cut.withdrawal.startswith(previous.rstrip("。., ")):
                    self._parts.clear()
                    previous = ""
                text = cut.withdrawal
            if self._visit and speech_turn.unresolved_change(previous, text):
                self._interrupted = True
            if self._priority and previous and speech_turn.revises(previous, text):
                await self._emit(previous, draft=True)
                self._parts.clear()
            # Do not even send an aside for optional spelling. The local
            # player can recover it, and a direct stop still takes priority.
            if speech_turn.addressed_elsewhere(text, previous=previous):
                self._interrupted = True
            if (self._visit and not self._interrupted and not previous
                    and isinstance(cut.segment, SpeechSegment) and len(cut.segment.audio) <= 4 * SAMPLE_RATE
                    and speech_turn.may_need_context(text)):
                self._preceding = cut.segment
            self._parts.append(text)
        if sum(map(len, self._parts)) > self.MAX_TEXT:
            raise AsrError("语音输入过长，请分段重试")
        if not self._speaking and not self._cuts:
            delay = 0.
            if self._onsets and text:
                combined = speech_turn.join_parts(self._parts)
                # The greeting, name and request may each be a separate cut.
                if speech_turn.unfinished_aside(combined):
                    delay = speech_turn.CONTINUATION
                elif not self._interrupted:
                    # A cut may fall between a negation and its verb.
                    delay = speech_turn.patience(combined, desktop=self._priority)
            self._deadline = cut.end + delay
            if self._audio_time is not None:
                # Compare like the capture clock (whole audio samples).
                # Float addition can otherwise defer an exact tick by 32 ms.
                self._deadline = round(self._deadline * SAMPLE_RATE) / SAMPLE_RATE

    async def _commit(self):
        self._deadline = None
        text = speech_turn.join_parts(self._parts)
        if self._interrupted or not text or speech_turn.addressed_elsewhere(text):
            await self._emit(text, draft=True)
            await self._discarded()
        elif (self.active and not self._corrected and len(self.retiring) < 2
              and not speech_turn.urgent(text)):
            self._corrected = True
            self._spelling = asyncio.create_task(dictation.correct(text))
            return
        else:
            await self._emit(text)
        self._reset()

    async def _advance(self, *, force=False):
        if not self._current():
            self._discard()
        elif self._recognizing and self._recognizing.done():
            job, self._recognizing = self._recognizing, None
            await self._collect(self._cuts.popleft(), job.result())
            self._decode_next()
        elif self._spelling and self._spelling.done():
            job, self._spelling = self._spelling, None
            raw = speech_turn.join_parts(self._parts)
            try:
                result = job.result()
            except Exception:
                result = None
            await self._emit(result if isinstance(result, str) and result.strip() else raw)
            self._reset()
        if self._deadline is not None and (force or self._finalizing or self._now() >= self._deadline):
            await self._commit()
        if self._finalizing and not self.pending and not self._speaking:
            self._finalizing = False
            self._forget_preview()
            await self.send({"type": "finalized"})

    async def events(self, events):
        if self._closed:
            return
        for index, event in enumerate(events):
            if isinstance(event, SpeechSegment):
                if not self._current():
                    self._discard()
                    continue
                if event.preview:
                    # An entire VAD backlog can arrive together. Never queue
                    # speculative work behind a confirmed recording.
                    if index + 1 == len(events) and not self.pending and (
                        not self._preview or self._preview[1].done()
                    ):
                        self._forget_preview()
                        self._preview = (event, asyncio.create_task(asyncio.to_thread(event.recognize)))
                    continue
                if len(self._cuts) >= self.MAX_CUTS:
                    raise AsrError("语音识别积压，请重试")
                self._extend()
                self._speaking = False
                self._cuts.append(_Cut(event, self._now(), self._take_preview(event)))
                self._decode_next()
            elif event["type"] == "speech_started":
                await self._onset(event)
            elif event["type"] == "speech_discarded":
                self._unresolved()
            elif event["type"] == "transcript":
                # Complete-utterance input remains compatible. If an earlier
                # cut is still decoding, maintain acoustic order.
                self._extend()
                self._forget_preview()
                self._speaking = False
                text = event["text"].strip()
                if not _has_speech(text):
                    self._unresolved()
                elif self._cuts:
                    if len(self._cuts) >= self.MAX_CUTS:
                        raise AsrError("语音识别积压，请重试")
                    self._cuts.append(_Cut(text, self._now(), None))
                elif self._current():
                    self._parts.append(text)
                    await self._commit()
            else:
                await self.send(event)
        await self._advance()

    async def drain(self):
        """Flush completed input in order. Closing a socket never calls this."""
        while self.pending or self._deadline is not None:
            if self.pending:
                await asyncio.wait((self.pending,))
            await self._advance(force=True)
        self._forget_preview()

    async def finalize(self):
        if self._closed:
            return
        if self._speaking:
            # The caller already flushed the VAD. An unmatched onset is
            # not confirmation of any command preceding it.
            self._unresolved()
        self._finalizing = True
        await self._advance()

    async def receive(self, read):
        # If input and a decode finish together, consume the packet first.
        # This prevents a queued onset or close from losing to a stale result.
        if not self.pending and self._deadline is None:
            return await read()
        incoming = asyncio.create_task(read())
        try:
            while True:
                jobs = (incoming, self.pending) if self.pending else (incoming,)
                # Live capture has a 16 kHz audio clock. Scheduling stalls are
                # not silence. Only a real packet or an explicit flush advances it.
                timeout = None
                if self._deadline is not None and not self._audio_time:
                    timeout = max(0, self._deadline - self._now())
                await asyncio.wait(jobs, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
                if incoming.done():
                    return incoming.result()
                await self._advance()
        finally:
            if not incoming.done():
                incoming.cancel()
                await asyncio.gather(incoming, return_exceptions=True)

    async def close(self):
        self._closed = True
        self._finalizing = False
        self._discard()
        if self._warm is not None:
            self._retire(self._warm)
            self._warm = None
        if self.retiring:
            await asyncio.sleep(0)
