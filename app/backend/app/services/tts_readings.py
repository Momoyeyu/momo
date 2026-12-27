"""v1 compatibility. Keep one utterance, a separate dictionary and its original receipt."""

from __future__ import annotations

import re
import unicodedata

from .tts_literals import Literals
from .tts_text import MAX_TEXT, SpeechTooLong, compact_text, expansion_fits


def _reading(text: str, readings: dict[str, str] | None) -> tuple[str, dict | None, str]:
    """Return the wire text, its dictionary and the expected post-lookup text.

    v1 has no range-scoped pronunciation option. If a name is also literal
    code, project *only* the ordinary occurrences once and omit the dictionary
    on that request. Substituting and then forwarding the map could recurse.
    """
    canonical = unicodedata.normalize("NFC", text).strip()
    if not readings:
        return text, readings, canonical
    names = {k.strip().casefold(): v.strip() for k, v in readings.items() if k.strip()}
    if not names:
        return text, readings, canonical

    words = "|".join(map(re.escape, sorted(names, key=len, reverse=True)))
    word = re.compile(rf"(?<![a-z0-9_@/-])(?:{words})(?![a-z0-9_/-])", re.IGNORECASE)
    if not word.search(canonical):
        return text, readings, canonical

    literals = Literals(canonical)
    protected = literals.protect(canonical)
    spoken = word.sub(lambda m: names.get(m[0].casefold(), m[0]), protected)
    result = literals.restore(spoken)
    if literals.contains_name(word):
        return result, None, result
    return text, readings, result


def gateway_line(script: str, spoken: str, language: str, readings: dict | None) -> tuple[str, dict | None]:
    """Avoid turning one valid input into an over-limit request through expansion."""
    wire, pronunciations, result = _reading(spoken, readings)
    grew = len(spoken) > len(script)
    if max(len(wire), len(result)) <= MAX_TEXT and (not grew or expansion_fits(result)):
        return wire, pronunciations
    short = compact_text(script, language)
    wire, pronunciations, result = _reading(short, readings)
    if len(wire) > MAX_TEXT or len(result) > MAX_TEXT:
        raise SpeechTooLong
    return wire, pronunciations
