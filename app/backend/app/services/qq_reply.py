"""Group the core's spoken sentences into QQ messages with durable text ranges."""

from dataclasses import dataclass
import re
import unicodedata


@dataclass(frozen=True)
class ReplySegment:
    start: int
    end: int
    text: str


# Match the JavaScript host's UTF-16 limit.
MAX_UNITS = 32_000
MAX_BUBBLES = 4
BUBBLE_COLUMNS = 144
PARAGRAPH = re.compile(r"\n[ \t]*\n")
LIST_ITEM = re.compile(r"\s*(?:[-*+] |\d+[.)、]\s*)")
URL_TAIL = re.compile(r"https?://[^\s<>。！？、，；：」』”]*\Z")


def _units(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _columns(text: str) -> int:
    return sum(2 if unicodedata.east_asian_width(ch) in {"F", "W"} else 1 for ch in text)


def group_reply(sentences: list[str], *, segment_starts: set[int] | None = None) -> list[ReplySegment]:
    """Cut at complete sentences and paragraphs without discarding any text.

    The offsets describe the untrimmed reply. Only channel payloads trim
    surrounding whitespace, so a delivery can acknowledge the exact prefix.
    """
    result: list[ReplySegment] = []
    prefix = 0
    current = ""
    for index, sentence in enumerate(sentences):
        if current and _units(current + sentence) > MAX_UNITS:
            if not current.strip():
                sentence = current + sentence
            else:
                result.append(ReplySegment(prefix, prefix + len(current), current.strip()))
                prefix += len(current)
            current = ""
        if _units(sentence) > MAX_UNITS:
            raise ValueError("A complete QQ reply sentence exceeds the channel limit")
        if current.strip() and sentence.strip() and len(result) < MAX_BUBBLES - 1:
            if segment_starts:
                selected = index in segment_starts
            else:
                separator = current[len(current.rstrip()):] + sentence[:len(sentence) - len(sentence.lstrip())]
                paragraph = PARAGRAPH.search(separator) and _columns(current.strip()) >= 42
                continues_list = LIST_ITEM.match(sentence) and any(LIST_ITEM.match(line) for line in current.splitlines())
                selected = not continues_list and (paragraph or _columns((current + sentence).strip()) > BUBBLE_COLUMNS)
            in_fence = (current.count("```") + current.count("~~~")) % 2 != 0
            in_quote = any(current.count(left) > current.count(right) for left, right in [("「", "」"), ("『", "』"), ("“", "”"), ("（", "）"), ("(", ")")])
            in_url = bool(URL_TAIL.search(current)) and not sentence[0].isspace()
            if selected and not (in_fence or in_quote or in_url):
                result.append(ReplySegment(prefix, prefix + len(current), current.strip()))
                prefix += len(current)
                current = ""
        current += sentence
    if current.strip():
        result.append(ReplySegment(prefix, prefix + len(current), current.strip()))
    return result
