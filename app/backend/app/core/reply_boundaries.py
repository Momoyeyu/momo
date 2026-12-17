"""Recognize semantic reply boundaries in model text, independent of SSE chunks."""

from enum import Enum, auto

MARKER = "<momo-break/>"
# Some local providers insert a space or a channel separator into the marker.
# Treat those as malformed controls. The literal/quoted paths below still win.
_PREFIXES = ("<momo-break", "</momo-break", "< momo-break", "<|momo-break", "<｜momo-break")
_BARE_MARKER = MARKER[1:]
_LIMIT = 64
_QUOTES = {'"': '"', "“": "”", "‘": "’", "「": "」", "『": "』", "«": "»"}

INSTRUCTION = (
    "For separate messages only, put the exact marker <momo-break/> on its own line between messages. "
    "Use it only where a new chat message would feel natural, at most three times. "
    "Never split a single sentence, a short answer, a list, URL or code block. "
    "Never use a boundary inside a word. To show the literal marker, put it in a code span "
    "or prefix it with a backslash. The marker is invisible to the reader."
)


class Boundary(Enum):
    BREAK = auto()
    INVALID = auto()


class ReplyBoundaries:
    """Small tokenizer with bounded control lookahead and Markdown literal protection."""

    def __init__(self):
        self._pending = ""
        self._quotes: list[str] = []
        self._code: tuple[str, int, bool] | None = None
        self._line_start = True
        self._previous = ""

    def push(self, text: str, *, final: bool = False) -> list[str | Boundary]:
        data = self._pending + text
        self._pending = ""
        output: list[str | Boundary] = []
        text_parts: list[str] = []
        pos = 0
        while pos < len(data):
            ch = data[pos]
            if ch in "`~":
                end = pos + 1
                while end < len(data) and data[end] == ch:
                    end += 1
                if end == len(data) and not final:
                    self._pending = data[pos:]
                    break
                self._delimiter(ch, end - pos)
                text_parts.append(data[pos:end])
                self._previous = ch
                pos = end
                continue
            if ch == "\\" and pos + 1 < len(data) and data[pos + 1] in '`~"\\':
                text_parts.append(data[pos:pos + 2])
                self._line_start = False
                self._previous = data[pos + 1]
                pos += 2
                continue
            if ch in "mM" and not self._code and not self._quotes:
                # A few providers lose the opening bracket. Match only the exact
                # remaining wire token, never a partial name, file path or URL.
                fragment = data[pos:pos + len(_BARE_MARKER)].lower()
                previous = self._previous
                attached = previous and previous.isascii() and (previous.isalnum() or previous in "-_/\\.")
                if not attached and not final and len(fragment) < len(_BARE_MARKER) and _BARE_MARKER.startswith(fragment):
                    self._pending = data[pos:]
                    break
                if not attached and fragment == _BARE_MARKER:
                    output.append(Boundary.INVALID)
                    pos += len(fragment)
                    continue
            if ch in "<\\":
                result = self._marker(data, pos, final)
                if result is None:
                    self._pending = data[pos:]
                    break
                end, token = result
                if end > pos:
                    if isinstance(token, Boundary):
                        if text_parts:
                            output.append("".join(text_parts))
                            text_parts.clear()
                        output.append(token)
                        self._previous = ""
                    else:
                        text_parts.append(token)
                        self._line_start = False
                        self._previous = token[-1]
                    pos = end
                    continue
            text_parts.append(ch)
            if not self._code:
                if self._quotes and ch == self._quotes[-1]:
                    self._quotes.pop()
                # A double quote directly after a number can be an inch mark.
                elif ch in _QUOTES and len(self._quotes) < 16 and not (ch == '"' and self._previous.isdigit()):
                    self._quotes.append(_QUOTES[ch])
            self._line_start = ch == "\n" or (self._line_start and ch in " \t")
            self._previous = ch
            pos += 1
        if text_parts:
            output.append("".join(text_parts))
        return output

    def _delimiter(self, char: str, size: int):
        if self._code:
            kind, length, fence = self._code
            if kind == char and ((fence and self._line_start and size >= length) or (not fence and size == length)):
                self._code = None
        elif not self._quotes:
            if self._line_start and size >= 3:
                self._code = (char, size, True)
            elif char == "`":
                self._code = (char, size, False)
        self._line_start = False

    def _marker(self, data: str, start: int, final: bool) -> tuple[int, str | Boundary] | None:
        escaped = data[start] == "\\"
        pos = start + int(escaped)
        probe = data[pos:pos + _LIMIT].lower()
        matching = next((prefix for prefix in _PREFIXES if probe.startswith(prefix)), None)
        if matching is None:
            if any(prefix.startswith(probe) for prefix in _PREFIXES):
                if not final:
                    return None
                if not escaped and len(probe) >= len("<momo-") and not self._code and not self._quotes:
                    return len(data), Boundary.INVALID
            return start, ""
        end = pos + len(matching)
        if end < len(data) and data[end] not in " \t\r\n/>":
            return start, ""  # For example, a literal <momo-breaker>.
        while end < len(data) and end - pos < _LIMIT and data[end] not in "><\n":
            end += 1
        if end == len(data) and not final and end - pos < _LIMIT:
            return None
        if end < len(data) and data[end] == ">":
            end += 1
        raw = data[pos:end]
        if self._code:
            return end, data[start:end]
        if escaped or self._quotes:
            return end, raw
        return end, Boundary.BREAK if raw == MARKER else Boundary.INVALID


def continuation_text(text: str) -> str:
    """Remove wire markers before returning assistant text to the tool loop."""
    return "".join(token if isinstance(token, str) else "\n\n" if token == Boundary.BREAK else ""
                   for token in ReplyBoundaries().push(text, final=True))
