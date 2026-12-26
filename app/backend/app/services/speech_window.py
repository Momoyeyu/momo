"""Local speech margins, independent of the recognizer and the model provider."""

from __future__ import annotations


class SpeechWindow:
    """A fixed-size ring indexed by the sample positions in Silero segments.

    A quiet interjection can come before VAD commits to a segment. Keep the
    preceding 17 input frames and up to three frames that VAD has already read
    while detecting silence. Neither margin adds a timer.
    """

    LEAD = 17 * 512
    TAIL = 3 * 512

    def __init__(self, capacity: int) -> None:
        import numpy as np

        self._audio = np.empty(capacity, dtype=np.float32)
        self._count = 0
        self._used = 0

    def push(self, frame) -> None:
        offset = self._count % self._audio.size
        first = min(frame.size, self._audio.size - offset)
        self._audio[offset : offset + first] = frame[:first]
        if first < frame.size:
            self._audio[: frame.size - first] = frame[first:]
        self._count += frame.size

    def take(self, segment, *, preview=False):
        import numpy as np

        # Older VAD bindings can provide samples without an absolute position.
        start = getattr(segment, "start", None)
        audio = segment.samples
        if start is None or start < self._count - self._audio.size or start + len(audio) > self._count:
            return np.array(audio, dtype=np.float32, copy=True)
        lo = max(0, self._used, self._count - self._audio.size, start - self.LEAD)
        hi = min(self._count, start + len(audio) + self.TAIL)
        if not preview:
            self._used = max(self._used, hi)
        if hi <= lo:
            return self._audio[:0]
        pos = lo % self._audio.size
        end = pos + hi - lo
        if end <= self._audio.size:
            return self._audio[pos:end]
        return np.concatenate((self._audio[pos:], self._audio[: end - self._audio.size]))

    def finish(self) -> None:
        self._used = self._count
