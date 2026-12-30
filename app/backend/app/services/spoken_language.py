"""Local acoustic checks for short speech and switches between languages."""

from __future__ import annotations

import re

from .speech_terms import term_spelling

# Rare SenseVoice code-switch error: a Japanese loanword followed by a
# digit and a string of phonetic kana in place of a Mandarin clause.
_SWITCH = re.compile(r"(?<=[ァ-ヶー]{3})2[ぁ-ゖァ-ヶー]{4,}[，。？！!?]?$")
_MANDARIN = re.compile(r"[\u3400-\u9fff]{4,}[，。？！!?]?$")
_NUMERALS = re.compile("[零〇两二三四五六七八九十百千万亿]")
_CONTROL = re.compile(
    r"不是|不要|我说|改口|叫我|不|没|别|停|无|勿|先|禁止|还是|允许|确认|取消|可以|同意|是的|"
    r"打开|关闭|退出|执行|删除|发送|批准|支付|转账|继续|点击|授权|好呀|好的|"
    r"ダメ|だめ|ない|やめ|なく|ません|じゃ|違う|はい|いいえ|許可|実行|承認|送信|"
    r"\b(?:yes|no|do|don't|not|stop|cancel|okay?|confirm|allow|never|wait)\b",
    re.IGNORECASE | re.ASCII,
)
_FILLERS = re.compile(r"嗯|呃|啊|哎|唉|噢|ねえ|あの")
_LITERAL = re.compile(r"""[「」『』“”‘’"'/\\\x60@<>{}_]|https?|\w+\.\w+""", re.ASCII)
_KANA = re.compile(r"[ぁ-ゖァ-ヶー]")
_HAN = re.compile(r"[\u3400-\u9fff]")


def _protected(text: str, merged: str) -> bool:
    if (
        _LITERAL.search(merged)
        or _CONTROL.findall(merged) != _CONTROL.findall(text)
        or _NUMERALS.findall(merged) != _NUMERALS.findall(text)
    ):
        return True
    return any(merged.count(token) < text.count(token) for token in _FILLERS.findall(text))


def _letters(text: str) -> str:
    return "".join(c for c in text if c.isalnum())


def short_speech(samples, rate):
    """For isolated interjections keep the actual word and 80 ms on either side.

    Long silent margins sometimes dominate short language predictions. Only
    trim if the whole syllable has clear support above its surrounding noise.
    """
    import numpy as np

    # A soft 220 ms interjection may span 1.4 s with the two VAD margins.
    if not rate // 3 <= len(samples) <= rate * 3 // 2:
        return samples
    amplitude = np.abs(samples)
    peak = amplitude.max()
    if peak < .003:
        return samples
    active = np.flatnonzero(amplitude > max(.0004, peak * .014))
    if not len(active) or active[-1] - active[0] > rate // 2:
        return samples
    margin = round(rate * .08)
    start, end = active[0] - margin, active[-1] + margin + 1
    if start <= 0 or end >= len(samples):
        return samples
    # A second, much quieter syllable can be a negation. Do not crop
    # either side if there is meaningful signal outside the candidate.
    if amplitude[:start].max() > .0004 or amplitude[end:].max() > .0004:
        return samples
    return samples[start:end]


def mixed_tail(result, samples, rate, decode) -> str:
    """Use one bounded second listen, never substitute an LLM's guess."""
    text = str(result.text or "")
    suspect = _SWITCH.search(text)
    if not suspect or _CONTROL.search(suspect[0]) or _LITERAL.search(text):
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
                and heard.startswith("你")
                and not _protected(suspect[0], heard)
                and not re.search(r"^(?:第?[零一二三四五六七八九十])|[零一二三四五六七八九十]号", heard)
            ):
                return text[:offset] + heard
            break
        offset += len(token)
    return text


# The decoder guesses one language per utterance. A clean gap can separate a
# short Japanese aside from a Mandarin sentence even when one was transliterated.
def _pause(result, samples, rate):
    """Choose at most one internal breath, away from affricates and held vowels."""
    import numpy as np

    stride = rate // 100
    length = len(samples) // stride
    if not 130 <= length <= 510:
        return None
    bins = samples[: length * stride].reshape(length, stride)
    db = 10 * np.log10(np.maximum(1e-10, np.mean(bins * bins, axis=1)))
    peak = np.percentile(db, 85)
    active = np.flatnonzero(db > peak - 16)
    if not len(active):
        return None
    edges = np.diff((db < max(-54, min(-38, peak - 21))).astype(int), prepend=0, append=0)
    best, cut = 9.35, None
    for left, right in zip(np.flatnonzero(edges == 1), np.flatnonzero(edges == -1), strict=True):
        gap = right - left
        mid = int((left + right) // 2)
        if (
            not 4 <= gap <= 25
            or left - active[0] < 29
            or active[-1] - right < 27
            or min(mid, length - mid) < 56
        ):
            continue
        prefix = "".join(
            t for t, pos in zip(result.tokens, result.timestamps) if pos <= mid / 100
        ).rstrip()
        if prefix and (prefix[-1] in "っッんンー" or re.search(r"[ァ-ヶ]{2}$", prefix)):
            continue
        # Prefer a low noise floor and equal speech support over the longest
        # silent interval, which may be part of a stop consonant.
        support = min(mid - active[0], active[-1] - mid)
        depth = min(35, max(0, -float(db[left:right].min()) - 39))
        score = min(gap, 8) * 0.5 + depth * 0.21 + support / 35
        score += 3 if prefix and prefix[-1] in "，、。！？" else 0
        score -= 3 if gap >= 14 else 0
        if score > best:
            best, cut = score, mid * stride
    return cut


def _loanword(text, first, last):
    """Only widen a clipped English word if all surrounding speech agrees."""
    old = re.findall("[A-Za-z]+", text)
    new = re.findall("[A-Za-z]+", first)
    if len(old) != 1 or len(new) != 1 or len(old[0]) > 2 or len(new[0]) < 4:
        return text
    if not first.endswith(new[0]) or old[0][0].lower() != new[0][0].lower():
        return text
    joined = first + last
    if _letters(joined) != _letters(text.replace(old[0], new[0])) or _protected(text, joined):
        return text
    # Restrict the expansion to known software titles and game terminology.
    word = term_spelling(new[0])
    return text.replace(old[0], word) if word else text


def _confirmed_negative(text, lang, first_lang, prefix, suffix, audio, rate, decode):
    """A local second opinion can recover a lost 'do not', never approval."""
    if (
        lang != first_lang
        or first_lang != "<|ja|>"
        or not _letters(text).startswith(_letters(prefix))
        or not re.fullmatch(r"(?:先)?(?:别|不要|勿)[\u3400-\u9fff]{1,4}[。！!？?]?", suffix)
        or _CONTROL.findall(text) != _CONTROL.findall(prefix)
        or _FILLERS.findall(text) != _FILLERS.findall(prefix + suffix)
        or _NUMERALS.findall(text) != _NUMERALS.findall(prefix + suffix)
        or any(token not in {"先", "别", "不要", "勿"} for token in _CONTROL.findall(suffix))
    ):
        return False
    import numpy as np

    try:
        confirmed = decode(np.pad(audio, (rate // 12, rate // 10)))
    except (RuntimeError, ValueError):
        return False
    return confirmed.lang == "<|zh|>" and _letters(confirmed.text) == _letters(suffix)


def multilingual(result, samples, rate, decode):
    """Read at most one clean boundary. Reuse the original when uncertain."""
    import numpy as np

    text = str(result.text or "")
    if not 4 <= len(text) <= 30 or _LITERAL.search(text) or not re.search(r"[ぁ-ヿ\u3400-\u9fff]", text):
        return text
    lang = getattr(result, "lang", "")
    if (
        lang not in {"<|ja|>", "<|zh|>"}
        or not getattr(result, "timestamps", None)
        or not getattr(result, "tokens", None)
    ):
        return text
    switch = _SWITCH.search(text)
    digits = re.findall(r"\d", text)
    if digits and (not switch or digits != ["2"]):
        return text
    english = re.search("[a-zA-Z]{3}", text)
    # An English-looking onset attached to a counter is occasionally a
    # Japanese adverb. Do not touch ordinary English words or trailing names.
    if english and not re.match(r"^[a-z]{3,5}[一二三四五六七八九十]", text):
        return text
    cut = _pause(result, samples, rate)
    if cut is None:
        return mixed_tail(result, samples, rate, decode)
    try:
        first = decode(np.pad(samples[:cut], (rate // 5, rate * 128 // 1000)))
        last = decode(np.pad(samples[cut:], (rate // 5, rate * 128 // 1000)))
    except (RuntimeError, ValueError):
        return text
    a = first.text.strip().rstrip("。？！.?!")
    b = last.text.strip()
    if not a or not b or a.endswith(("っ", "ッ", "ん", "ン", "ー")):
        return text
    if first.lang == last.lang == "<|zh|>" and re.search("[a-zA-Z]", text):
        return _loanword(text, a, b)
    if {first.lang, last.lang} != {"<|zh|>", "<|ja|>"}:
        return text
    zh, ja = (a, b) if first.lang == "<|zh|>" else (b, a)
    if len(_KANA.findall(ja)) < 2 or len(_letters(ja)) < 3 or len(_HAN.findall(zh)) < 3:
        return text
    merged = a + "，" + b
    if re.search(r"\d|[a-zA-Z]", merged) or _LITERAL.search(merged):
        return text
    if english and not (
        first.lang == "<|ja|>"
        and _KANA.match(a)
        and re.sub("^[a-z]+", "", _letters(text))[1:] == _letters(b)
        and re.findall("[一二三四五六七八九十]", text) == re.findall("[一二三四五六七八九十]", merged)
    ):
        return text
    if _protected(text, merged) and not _confirmed_negative(
        text, lang, first.lang, a, b, samples[cut:], rate, decode
    ):
        return text
    whole = _letters(text)
    # A numeral at a kana boundary is only reconsidered when both
    # languages agree on the preceding loanword and the Mandarin onset.
    if switch and _letters(text[: switch.start()])[-3:] + "你" not in _letters(merged):
        return text
    if abs(len(_letters(merged)) - len(whole)) > max(3, len(whole) // 3):
        return text
    if not (
        whole.startswith(_letters(a)[:3])
        or whole.endswith(_letters(b)[-3:])
        or switch
        or (lang == "<|ja|>" and whole.endswith(_letters(ja)[-2:]))
    ):
        return text
    # Never turn a Chinese name immediately before the Japanese phrase into
    # additional kana. Address spelling belongs to the optional name check.
    if (
        lang == "<|zh|>"
        and re.match(r"^[\u3400-\u9fff]{2,5}[ぁ-ヿ]{2}", text)
        and first.lang == "<|ja|>"
        and _KANA.match(a)
    ):
        return text
    return text if _letters(merged) == whole else merged


def shortened_pause(samples, rate: int):
    """Recheck one short reversal, retaining every non-silent sample."""
    import numpy as np

    if not 0 < len(samples) <= 6 * rate:
        return None
    edges = np.flatnonzero(np.abs(samples) > .0004)
    if not len(edges):
        return None
    # Leave 80 ms around the phrase, 60 ms on either side of an
    # internal quiet interval of at least 240 ms.
    edge = round(.08 * rate)
    side = round(.06 * rate)
    start = max(0, edges[0] - edge)
    pieces = []
    for i in np.flatnonzero(np.diff(edges) > .24 * rate):
        pieces.append(samples[start:edges[i] + side])
        start = edges[i + 1] - side
    pieces.append(samples[start:edges[-1] + edge + 1])
    if sum(map(len, pieces)) >= len(samples) or len(pieces) > 4:
        return None
    return np.concatenate(pieces)
