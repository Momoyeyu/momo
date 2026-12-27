"""Plain speech projection. Never edit a script, reference transcript or receipt."""

from __future__ import annotations

import re

from .tts_literals import Literals
from .tts_numbers import read_numbers

MAX_TEXT = 2000

# The v1 gateway can deliver 64 phrases per request. The tightest engine
# merges fragments under five characters, and may wrap at a soft break
# from character 12. Use an upper bound instead of duplicating its splitter.
_PHRASES = 64
_SENTENCE_BREAK = re.compile(r"[。！？!?]|\.\s|\n")


def expansion_fits(text: str) -> bool:
    if len(text) <= 5 * _PHRASES:
        return True
    return len(text) // 12 + len(_SENTENCE_BREAK.findall(text)) < _PHRASES


class SpeechTooLong(Exception):
    """Never split a presentation receipt or speak a truncated instruction."""


_DASHES = "-－‐‑—–―‒﹘﹣⸺⸻─━⎯⏤"
_WAVES = "~～〜"
_PAUSES = _DASHES + _WAVES
_MENTION = re.compile(
    rf"""(?:[「『“‘《]|(?<![A-Za-z0-9])["']) *([{re.escape(_PAUSES)}−…⋯.?!？！。]+) *(?:[」』”’》]|["'](?![A-Za-z0-9]))"""
)
_BARE_DASH = re.compile(
    r"(?P<context>符号|标点|(?:名字|昵称|名称|文本|文字|标题|句子|文件名|标识符)[里中]?(?:有|用|加|写|含)|里用)"
    r" *(?:——|--|──) *(?=吗|么|怎么读|怎么念|是什么符号)"
)
_NAMES = {
    "zh": ("破折号", "连字符", "波浪号", "省略号", "问号", "感叹号", "句号"),
    "ja": ("ダッシュ", "ハイフン", "波ダッシュ", "三点リーダー", "疑問符", "感嘆符", "句点"),
    "en": ("dash", "hyphen", "tilde", "ellipsis", "question mark", "exclamation mark", "period"),
}
_PAUSE = {"zh": "，", "ja": "、", "en": ","}
_END = {"zh": "。", "ja": "。", "en": "."}
_EMPHASIS = re.compile(
    r"(?<![a-zA-Z0-9_])(?P<open>\*{1,3}|_{1,2}|~~)(?=\S)(?P<body>[^\n*_]+?)"
    r"(?<=\S)(?P=open)(?![a-zA-Z0-9_])"
)
_PREFIX = re.compile(r"(?m)^[ \t]*(?:#{1,6}|>+|[-*+•])[ \t]+(?![0-9])")
_QUOTES = re.compile(r"""[“”「」『』《》"]|(?<![a-zA-Z0-9])['‘’]|['‘’](?![a-zA-Z0-9])""")
_BRACKETS = re.compile(r"[（(【\[]([^()（）【】\[\]\n]*)[)）】\]]")
_DASH = re.compile(rf"[{re.escape(_PAUSES)}]+|−{{2,}}")
_CLUSTER = re.compile(r"(?:[?!？！,，。;；、…⋯\r\n]|\.\.++)(?:[ \t]*(?:[?!？！,，。;；、…⋯\r\n]|\.\.++))*")
_NUMERIC_LEFT = re.compile(r"[0-9](?: *[a-zA-Z]{1,4}|[%％‰℃℉°])?\s*$")
_NUMERIC_RIGHT = re.compile(r"\s*[-−－]?[0-9]")
_VARIABLES = re.compile(r"(?<![a-zA-Z0-9_])[a-zA-Z]\s*$")
_VARIABLE_RIGHT = re.compile(r"\s*[a-zA-Z](?![a-zA-Z0-9_])")
_DOTS = re.compile(r"[·•・](?:[ \t]*[·•・])+")
_ELLIPSIS = re.compile(r"\.{2,}|[…⋯]+")
_BEFORE_NUMBER = re.compile(r"(?<![0-9-])(?:--++(?=[0-9])|-++(?=\+[0-9]))")
_MIXED_SIGN = re.compile(r"([—–―─━~～〜])([\-－−])(?=[0-9])")
_ENTITIES = re.compile(r"&(amp|nbsp|quot|apos|hellip|[mn]dash|lt|gt);")
_ENTITY_TEXT = {
    "amp": "&",
    "nbsp": " ",
    "quot": '"',
    "apos": "'",
    "hellip": "…",
    "mdash": "—",
    "ndash": "–",
    "lt": "<",
    "gt": ">",
}


def _mention(m: re.Match, lang: str) -> str:
    token = m[1]
    if lang == "zh" and len(token) in (2, 3) and all(c in "?？!！" for c in token):
        marks = ["问号" if c in "?？" else "感叹号" for c in token]
        if len(set(marks)) == 1:
            return ("两个" if len(token) == 2 else "三个") + marks[0]
        return "".join(marks)
    if token == "−":
        name = {"zh": "负号", "ja": "マイナス", "en": "minus"}[lang]
        return "" if m.string.endswith(name, 0, m.start()) else name
    if token[0] in _DASHES or token[0] == "−":
        index = int(token in ("-", "－", "‐", "‑"))
    elif token[0] in _WAVES:
        index = 2
    elif token.startswith(("…", "⋯", "..")):
        index = 3
    elif token[0] in "?？":
        index = 4
    elif token[0] in "!！":
        index = 5
    else:
        index = 6
    name = _NAMES[lang][index]
    return "" if m.string.endswith(name, 0, m.start()) else name


def _plain_text(text: str, lang: str) -> str:
    text = _ENTITIES.sub(lambda m: _ENTITY_TEXT[m[1]], text)
    text = _PREFIX.sub("", text)
    if "*" in text or "_" in text or "~~" in text:
        text = _EMPHASIS.sub(r"\g<body>", text)
    # Repeated middle dots are an ellipsis, a single one can be part of a name.
    text = _DOTS.sub("…", text)
    text = _MENTION.sub(lambda m: _mention(m, lang), text)
    if lang == "zh":
        text = _BARE_DASH.sub(r"\g<context>破折号", text)
    text = _QUOTES.sub("", text)
    # Nested asides become neighbouring pauses, not discarded words.
    for _ in range(3):
        text, count = _BRACKETS.subn(lambda m: _PAUSE[lang] + m[1] + _PAUSE[lang], text)
        if not count:
            break
    return text.strip(" \t\r\n,，、")


def _dash(m: re.Match) -> str:
    value = m[0]
    before = m.string[max(0, m.start() - 12) : m.start()]
    after = m.string[m.end() : m.end() + 12]
    if value in ("-", "－", "﹣", "--", "−−"):
        if _VARIABLES.search(before) and _VARIABLE_RIGHT.match(after):
            return value
        if _NUMERIC_LEFT.search(before) and _NUMERIC_RIGHT.match(after):
            return value
        if value != "--" and after[:1].isdecimal():
            return value
    return "…"


def _pauses(text: str, lang: str) -> str:
    def ordinary(mark: re.Match) -> str:
        group = mark[0]
        if len(group) == 1 and group not in "…⋯\r\n":
            return group
        for choices in ("?？", "!！", "。"):
            for c in group:
                if c in choices:
                    return c
        if not mark.start() or text[mark.start() - 1] in ":：":
            return ""
        if mark.end() == len(text):
            return _END[lang]
        return _PAUSE[lang]

    text = _MIXED_SIGN.sub(r"\1 \2", text)
    text = _DASH.sub(_dash, text)
    text = _CLUSTER.sub(ordinary, text)
    text = re.sub(r"[,，、;；] *(?=\.(?![0-9]))", "", text)
    text = re.sub(r"[ \t]+([,，、;；。！？?!])", r"\1", text)
    if lang == "en":
        text = re.sub(r"(?<=\.),", "", text)
        text = re.sub(r",(?=[^\s\d])", ", ", text)
    else:
        text = re.sub(r"(?<=[，、]) +", "", text)
    return text.strip()


def _render(script: str, language: str, *, expand: bool) -> str:
    literals = Literals(script)
    text = _plain_text(literals.protect(script), language)
    text = _ELLIPSIS.sub("…", text)
    text = read_numbers(text, language, compact=not expand)
    text = _BEFORE_NUMBER.sub("…", text)
    return literals.restore(_pauses(text, language))


def compact_text(script: str, language: str) -> str:
    return _render(script.strip(), language if language in _PAUSE else "zh", expand=False)


def spoken_text(script: str, language: str) -> str:
    """An empty reading is intentional silence. Keep an over-budget line atomic."""
    if len(script) > MAX_TEXT:
        raise SpeechTooLong
    if not any(c.isalnum() for c in script):
        return ""
    lang = language if language in _PAUSE else "zh"
    original = script.strip()
    projected = original
    # A formatting pass can reveal a neighbouring number (e.g. after a
    # heading or inline emphasis). Use a bounded fixed point. Keep ambiguous,
    # self-rewriting input literal instead of guessing or dropping a suffix.
    for _ in range(3):
        expand = expansion_fits(projected)
        candidate = _render(projected, lang, expand=expand)
        if expand and len(candidate) > len(projected) and not expansion_fits(candidate):
            candidate = compact_text(projected, lang)
        if len(candidate) > MAX_TEXT:
            return original
        if candidate == projected:
            return candidate
        if not any(c.isalnum() for c in candidate):
            return ""
        projected = candidate
    return original
