"""Local speech margins, independent of the recognizer and the model provider."""

from __future__ import annotations


def _has_signal(samples) -> bool:
    """At 16 kHz, require at least 1 ms worth of samples above a single s16 step."""
    import numpy as np

    return bool(np.count_nonzero(np.abs(samples) > 1 / 32768) >= 16)


class SpeechWindow:
    """A fixed-size ring indexed by the sample positions in Silero segments.

    A quiet interjection can come before VAD commits to a segment. Keep the
    preceding 17 input frames and up to three frames that VAD has already read
    while detecting silence. Neither margin adds a timer.
    """

    LEAD = 17 * 512
    TAIL = 3 * 512

    def __init__(self, capacity: int, *, microphone=False) -> None:
        import numpy as np

        self._microphone = microphone
        self._audio = np.empty(capacity, dtype=np.float32)
        self._count = 0
        self._used = 0
        self._preview_start: int | None = None

    def push(self, frame) -> None:
        offset = self._count % self._audio.size
        first = min(frame.size, self._audio.size - offset)
        self._audio[offset : offset + first] = frame[:first]
        if first < frame.size:
            self._audio[: frame.size - first] = frame[first:]
        self._count += frame.size

    def confirms_onset(self) -> bool:
        # Silero can confirm speech several frames after the first sample.
        # Inspect up to 128 ms already buffered, never wait for another frame.
        if not self._microphone:
            return True
        length = min(self._count - self._used, self._audio.size, 4 * 512)
        return _has_signal(self._slice(self._count - length, length))

    def _slice(self, start, length):
        import numpy as np

        pos = start % self._audio.size
        end = pos + length
        if end <= self._audio.size:
            return self._audio[pos:end]
        return np.concatenate((self._audio[pos:], self._audio[: end - self._audio.size]))

    def take(self, segment, *, preview=False):
        import numpy as np

        if not preview:
            self._preview_start = None
        # Older VAD bindings can provide samples without an absolute position.
        start = getattr(segment, "start", None)
        audio = segment.samples
        if start is None or start < self._count - self._audio.size or start + len(audio) > self._count:
            samples = np.array(audio, dtype=np.float32, copy=True)
            return samples[:0] if self._microphone and not _has_signal(samples) else samples
        # Check the detector span before adding margins. A previous word in
        # the lead must not validate a later glitch or claim the next onset.
        if self._microphone and not _has_signal(self._slice(start, len(audio))):
            return self._audio[:0]
        # The early detector can split a brief pause that the authoritative
        # endpoint keeps. Remember only the first valid offset. Reconstruct
        # the whole candidate from the existing ring, including the pause.
        origin = start
        if preview:
            if self._preview_start is None:
                self._preview_start = start
            origin = self._preview_start
        lo = max(0, self._used, self._count - self._audio.size, origin - self.LEAD)
        hi = min(self._count, start + len(audio) + self.TAIL)
        if not preview:
            self._used = max(self._used, hi)
        if hi <= lo:
            return self._audio[:0]
        return self._slice(lo, hi - lo)

    def finish(self) -> None:
        self._used = self._count
        self._preview_start = None
