"""Convert public model text into durable sentence events for game presentation."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Iterator

from ..core.performance import allowed_act
from ..core.sentences import Sentence, SentenceStream
from ..models import TurnEvent
from . import checkpoint
from .qq_reply import group_reply


class ReplyPresenter:
    def __init__(
        self,
        generation: int,
        at: str,
        source: str,
        presentation: dict | None,
        cancelled: Callable[[], bool],
    ) -> None:
        self.generation = generation
        self.at = at
        self.instant_message = source in {"qq", "im"}
        self.presentation = presentation
        self.cancelled = cancelled
        self.splitter = SentenceStream(model_boundaries=source == "meeting" or self.instant_message)
        self.sequence = 0
        self.interrupted = False
        self.phone_sentences: list[str] = []
        self.segment_starts: set[int] = set()

    def push(self, text: str) -> Iterator[TurnEvent]:
        return self._publish(self.splitter.push(text))

    def finish_model_output(self) -> Iterator[TurnEvent]:
        return self._publish(self.splitter.finish_model_output())

    def flush(self) -> Iterator[TurnEvent]:
        return self._publish(self.splitter.flush())

    def _publish(self, sentences: Iterable[Sentence]) -> Iterator[TurnEvent]:
        for sentence in sentences:
            text = (sentence.raw or sentence.text) if self.instant_message else sentence.text
            if self.cancelled() or (text and not checkpoint.append_sentence(text, self.generation, self.at)):
                self.interrupted = True
                return
            event = {
                "t": "sentence",
                "generation": self.generation,
                "no": self.sequence,
                "text": text,
                "at": self.at,
                "cues": [
                    {"id": f"{self.sequence}:{index}", "offset": cue.offset, **payload}
                    for index, cue in enumerate(sentence.cues)
                    if (payload := allowed_act(cue.payload, self.presentation))
                ],
                **checkpoint.event_metadata(self.generation, self.at),
            }
            self.sequence += 1
            if sentence.starts_segment:
                event["startsSegment"] = True
            if self.instant_message and text:
                if sentence.starts_segment:
                    self.segment_starts.add(len(self.phone_sentences))
                self.phone_sentences.append(text)
            yield event

    def phone_draft(self, publish_draft: Callable[[str], None]) -> Iterator[TurnEvent]:
        if not self.phone_sentences:
            return
        invalid_boundaries = self.splitter.invalid_boundaries
        segments = group_reply(self.phone_sentences, segment_starts=None if invalid_boundaries else self.segment_starts)
        if segments:
            publish_draft(segments[0].text)
        if invalid_boundaries:
            yield {"t": "reply_boundary_fallback"}
