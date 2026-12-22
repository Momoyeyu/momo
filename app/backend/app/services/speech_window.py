"""Local speech margins, independent of the recognizer and the model provider."""

from __future__ import annotations

import re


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

    def take(self, segment):
        import numpy as np

        # Older VAD bindings can provide samples without an absolute position.
        start = getattr(segment, "start", None)
        audio = segment.samples
        if start is None or start < self._count - self._audio.size or start + len(audio) > self._count:
            return np.array(audio, dtype=np.float32, copy=True)
        lo = max(0, self._used, self._count - self._audio.size, start - self.LEAD)
        hi = min(self._count, start + len(audio) + self.TAIL)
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


# Rare SenseVoice code-switch error: a Japanese loanword followed by a
# digit and a string of phonetic kana in place of a Mandarin clause.
_SWITCH = re.compile(r"(?<=[ァ-ヶー]{3})[12][ぁ-ゖァ-ヶー]{4,}[，。？！!?]?$")
_MANDARIN = re.compile(r"[\u3400-\u9fff]{4,}[，。？！!?]?$")
_PROTECTED = re.compile(r"ない|なく|ません|だめ|やめ|禁止|なくて|ぬ|ダメ")


def mixed_tail(result, samples, rate, decode) -> str:
    """Use one bounded second listen, never substitute an LLM's guess."""
    text = str(result.text or "")
    suspect = _SWITCH.search(text)
    if not suspect or _PROTECTED.search(suspect[0]) or re.search(r"[「」『』“”/\x60]", text):
        return text
    tokens = list(getattr(result, "tokens", ()))
    times = list(getattr(result, "timestamps", ()))
    if len(times) != len(tokens) or "".join(tokens) != text:
        return text
    offset = 0
    for token, t in zip(tokens, times):
        if offset == suspect.start() and 0.2 <= t and 0.75 < len(samples) / rate - t < 3.5:
            import numpy as np

            tail = samples[int((t - 0.11) * rate) :]
            try:
                heard = decode(np.pad(tail, (rate // 5, rate // 8))).text
            except (RuntimeError, ValueError):
                return text
            if (
                isinstance(heard, str)
                and _MANDARIN.fullmatch(heard)
                and not re.search(r"^(?:第?[零一二三四五六七八九十])|[零一二三四五六七八九十]号", heard)
            ):
                return text[:offset] + heard
            break
        offset += len(token)
    return text
