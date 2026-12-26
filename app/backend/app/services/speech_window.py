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

# The decoder guesses one language per utterance. A clean gap can separate a
# short Japanese aside from a Mandarin sentence even when one was transliterated.
_KANA = re.compile(r"[ぁ-ゖァ-ヶー]")
_KEEP = re.compile(r"不|没|别|停|无|勿|先|禁止|还是|不是|不要|我说|改口|叫我|嗯|呃|啊|哎|ねえ|あの|ダメ|だめ|ない|やめ|なく|ません|じゃ|違う")
_SENSITIVE = re.compile(r"[「」『』“”/\x60@<>]|(?:https?|\w+\.\w+)|[a-zA-Z]{3}", re.ASCII)


def _pause(result, samples, rate):
    """Choose at most one internal breath, away from affricates and held vowels."""
    import numpy as np

    stride = rate // 100
    length = len(samples) // stride
    if not 130 <= length <= 510:
        return None
    bins = samples[:length*stride].reshape(length, stride)
    db = 10 * np.log10(np.maximum(1e-10, np.mean(bins*bins, axis=1)))
    peak = np.percentile(db, 85)
    active = np.flatnonzero(db > peak - 16)
    if not len(active):
        return None
    edges = np.diff((db < max(-54, min(-38, peak-21))).astype(int), prepend=0, append=0)
    best, cut = 9.35, None
    for left, right in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1), strict=True):
        gap = right - left
        mid = int((left + right) // 2)
        if not 4 <= gap <= 25 or left-active[0] < 29 or active[-1]-right < 27 or min(mid, length-mid)<56:
            continue
        prefix = "".join(t for t, pos in zip(result.tokens, result.timestamps) if pos <= mid/100).rstrip()
        if not prefix or prefix[-1] in "っッんンー" or re.search(r"[ァ-ヶ]{2}$", prefix):
            continue
        # Prefer a low noise floor and equal speech support over the longest
        # silent interval, which may be part of a stop consonant.
        support = min(mid-active[0], active[-1]-mid)
        depth = min(35, max(0, -float(db[left:right].min())-39))
        score = min(gap, 8)*.5 + depth*.21 + support/35
        score += 3 if prefix[-1] in "，、。！？" else 0
        score -= 3 if gap >= 14 else 0
        if score > best:
            best, cut = score, mid*stride
    return cut


def multilingual(result, samples, rate, decode):
    """Two independent local reads must support a language change.

    Digits, file names, user corrections and quoted text are protected. The
    phrase must remain recognizable on at least one side of the boundary.
    """
    import numpy as np

    text = str(result.text or "")
    if not 4 <= len(text) <= 30 or _SENSITIVE.search(text) or not re.search(r"[ぁ-ヿ\u3400-\u9fff]", text):
        return text
    lang = getattr(result, "lang", "")
    if lang not in {"<|ja|>", "<|zh|>"} or not getattr(result,"timestamps", None):
        return text
    if re.search(r"\d",text) and not _SWITCH.search(text):
        return text
    cut = _pause(result, samples, rate)
    if cut is None:
        return mixed_tail(result, samples, rate, decode)
    try:
        first = decode(np.pad(samples[:cut], (rate//5, rate*128//1000)))
        last = decode(np.pad(samples[cut:], (rate//5, rate*128//1000)))
    except (RuntimeError, ValueError):
        return text
    if {first.lang, last.lang} != {"<|zh|>", "<|ja|>"}:
        return text
    a = first.text.strip().rstrip("。？！.?!")
    b = last.text.strip()
    zh, ja = (a,b) if first.lang == "<|zh|>" else (b,a)
    if len(_KANA.findall(ja)) < 3 or len(re.findall(r"[\u3400-\u9fff]", zh)) < 3:
        return text
    if a.endswith(("っ","ッ","ん","ン","ー")) or not b:
        return text
    merged = a + "，" + b
    if _SENSITIVE.search(merged) or re.search(r"\d", merged):
        return text
    if any(merged.count(w) < text.count(w) for w in _KEEP.findall(text)):
        return text

    def letters(s):
        return "".join(t for t in s if t.isalnum())

    whole = letters(text)
    if abs(len(letters(merged)) - len(whole)) > max(3,len(whole)//3):
        return text
    if not (whole.startswith(letters(a)[:3]) or whole.endswith(letters(b)[-3:]) or
            _SWITCH.search(text) or (lang=="<|ja|>" and whole.endswith(letters(ja)[-2:]))):
        return text
    return text if letters(merged) == whole else merged
