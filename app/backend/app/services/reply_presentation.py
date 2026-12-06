"""Convert public model text into durable sentence events for game presentation."""

from __future__ import annotations

from collections.abc import Callable, Iterable, Iterator
import re

from ..core.performance import allowed_act
from ..core.sentences import Sentence, SentenceStream
from ..models import TurnEvent
from . import checkpoint
from .qq_reply import group_reply


def clean_game_acknowledgement(text: str) -> str:
    """Quarantine the trailing provider syntax without altering ordinary dialogue."""
    marker = re.search(r'<[/]?[|｜]+(?:DSML[|｜]+|(?:D(?:S(?:M(?:L)?)?)?)?$)', text)
    return text[:marker.start()] if marker else text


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
        self.source = source
        self.presentation = presentation
        self.cancelled = cancelled
        self.splitter = SentenceStream(model_boundaries=source in {"meeting", "qq"})
        self.sequence = 0
        self.interrupted = False
        self.qq_sentences: list[str] = []
        self.qq_starts: set[int] = set()

    def push(self, text: str) -> Iterator[TurnEvent]:
        return self._publish(self.splitter.push(text))

    def finish_model_output(self) -> Iterator[TurnEvent]:
        return self._publish(self.splitter.finish_model_output())

    def flush(self) -> Iterator[TurnEvent]:
        return self._publish(self.splitter.flush())

    def _publish(self, sentences: Iterable[Sentence]) -> Iterator[TurnEvent]:
        for sentence in sentences:
            text = (sentence.raw or sentence.text) if self.source == "qq" else sentence.text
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
            if self.source == "qq" and text:
                if sentence.starts_segment:
                    self.qq_starts.add(len(self.qq_sentences))
                self.qq_sentences.append(text)
            yield event

    def qq_draft(self, publish_draft: Callable[[str], None]) -> Iterator[TurnEvent]:
        if not self.qq_sentences:
            return
        invalid_boundaries = self.splitter.invalid_boundaries
        segments = group_reply(self.qq_sentences, segment_starts=None if invalid_boundaries else self.qq_starts)
        if segments:
            publish_draft(segments[0].text)
        if invalid_boundaries:
            yield {"t": "reply_boundary_fallback"}
