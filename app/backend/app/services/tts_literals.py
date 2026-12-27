"""Keep literal spans intact while formatting speech, without a global placeholder table."""

from __future__ import annotations

import re

# Full URLs take priority over the punctuation inside queries. A typographic
# pause adjacent to a URL belongs to the surrounding prose.
_SUFFIX = r"""[^\s<>"'，。！？、；：『』「」“”‘’（）【】…—–―─━]"""
_PATH = rf"(?:[A-Z]:|~|\.{{1,2}})?[/\\](?:(?![,!?;]){_SUFFIX})++"
_FILE_PATH = (
    r"""(?:[a-z]:|~|\.\.?|[0-9]{4}-[0-9]{2}-[0-9]{2})?[/\\]"""
    r"""[^\s<>"'，。！？、；：『』「」“”‘’（）【】,!?;]*?\.[a-z0-9]{1,12}(?=$|[\s，。！？、；：,!?;])"""
)
_DOMAIN = r"(?:[A-Z0-9_][A-Z0-9_-]{0,62}\.)+[A-Z]{2,63}(?![A-Z0-9_\[(])"
_ADDRESS = (
    rf"(?:https?://|ftp://|www\.){_SUFFIX}++"
    rf"|(?<![A-Z0-9_.@+-])(?:[A-Z0-9._%+-]++@)?{_DOMAIN}(?::[0-9]+)?(?:/{_SUFFIX}++)?"
    rf"|{_FILE_PATH}|(?<![0-9]){_PATH}"
    r"|\[[0-9a-f:]*::[0-9a-f:]*\](?::[0-9]+)?"
    r"|(?<![a-f0-9:])(?:(?:[0-9a-f]{0,4}:){3,7}[0-9a-f:]+|[0-9a-f]{0,4}::[0-9a-f:]+)"
)
# A call may have arguments that themselves call a function or use an
# index. Bound the grammar to one nested group, without recursive matching.
_GROUPS = r"(?:\((?:[^()\n]++|\([^()\n]*+\))*+\)|\[(?:[^\[\]\n]++|\[[^\[\]\n]*+\])*+\])"
_CODE = (
    r"(?P<fence>(?<!\x60)\x60++)[\s\S]*?(?P=fence)(?!\x60)"
    r"|(?<![a-z0-9_+-])(?:--?|\+)[a-z_][a-z0-9_-]*+(?!['’][a-z])(?:\.[a-z0-9_-]+)*(?:=[^\s，。！？、；—…]+)?"
    r"""|\{(?=[^{}\n]*(?::|;))(?:[^{}]++|\{[^{}]*+\})*+\}"""
    rf"|(?<![a-z_])[a-z_][a-z0-9_.]*+{_GROUPS}++(?:--|\+\+)?"
    r"|(?<![a-z0-9_])__[a-z][a-z0-9_]*__\b|(?:<->|--?>|<--?)"
    r"|(?<![a-z0-9_])[a-z_][a-z0-9_]*+(?:[.‐‑-][a-z0-9_]++)++(?:\+[a-z0-9_.-]+)?(?:['’]s)?"
    rf"|(?<![a-z0-9_])[a-z_][a-z0-9_]* *(?:[-+/*]=|:=|==|=) *[a-z0-9_.+-]+{_GROUPS}*+"
    r"|(?<![a-z0-9_])(?:[a-z]--(?![a-z0-9_\-])|(?-i:[A-Z]--[A-Z])(?![a-z0-9_]))"
    r"|(?<![a-z0-9_])[a-z_][a-z0-9_]*--(?= *(?:[;,+*/=)\]}]|和|的值|变量|自减))"
    r"|(?<![a-z0-9_])[a-z_][a-z0-9_]*--[a-z0-9_]+\.[a-z0-9]{1,12}\b"
    r"|(?<![a-z0-9_])(?:[a-z][a-z0-9_]*['’][a-z]+(?:['’][a-z]+)*|[a-z]+s['’](?=\s))"
    r"|(?<![a-z0-9_])(?:[0-9]++-)+[a-z][a-z0-9_-]*"
)
_STRUCTURED = (
    r"(?<![a-z0-9_.])(?:[0-9]+\.){2,}[0-9]+(?:[-+][a-z0-9_.-]+)?"
    r"|(?<![0-9])[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}-(?![0-9]{4}-[0-9]{1,2}-[0-9]{1,2})[a-z0-9_-]+"
    r"|(?<![0-9_])(?:\+?[0-9]{1,3} +)?0[0-9]{2,3} *- *[0-9]{7,8}(?![0-9])"
    r"|(?<![a-z0-9_.])(?:v[0-9]+\.)[0-9.]+--[a-z0-9_.-]+"
    r"|[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9:.]+(?:Z|[+-][0-9]{2}:[0-9]{2})?"
    r"|[0-9]{1,2}:[0-9]{2}(?::[0-9]{2}[+-]|\+)[0-9]{2}:[0-9]{2}(?!:)"
    r"|[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}[/\\][^\s，。！？、；：]+"
    r"|(?<![a-z0-9_.])[+-]?[0-9]++(?:\.[0-9]++)?[eE][+-]?[0-9]+"
    r"|(?<![a-z0-9_.])(?:[0-9]{1,3},)+[0-9]{3}(?:\.[0-9]+)?"
)
# Preserve grouping and precedence. Do not remove parentheses from math, or
# turn a variable expression into a negative number in the prose pass.
# Already protected subscripts, calls and assignment operands are also atoms.
_VARIABLE = r"(?:[a-z][0-9]*+|[\u0370-\u03ff][a-z0-9]*+|[\U0001D400-\U0001D7FF\ue000-\uf8ff])"
_ATOM = (
    rf"(?:{_VARIABLE}|[0-9]++(?:\.[0-9]++)?[%％]?|[(（][a-z0-9 .+*/×=÷−^%％-]{{1,120}}+[)）])"
    r"[²³¹⁰⁴-⁹]*+"
)
_FORMULA = re.compile(
    rf"(?<![a-z0-9_.°])[-+−]?{_ATOM}(?: *[-+*/=×÷−－^%] *[-+−]?{_ATOM})++(?![a-z0-9_])",
    re.IGNORECASE | re.ASCII,
)
_LITERAL = re.compile(
    r"(?P<link>!?\[(?P<label>[^\[\]\n]*)\]\((?:[^()\s]++|\([^()\s]*+\))++"
    r"""(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\))"""
    r"|(?P<tag></?(?:b|i|u|s|em|strong|del|mark|small|span|p|br|div|a|li|ul|ol|h[1-6])"
    r"(?:\s[^<>]*+)?/?>)"
    r"|(?P<inline><code(?:\s[^<>]*)?>(?P<snippet>[^<]*)</code>)"
    # A spoken restart such as "I--I don't" resembles a variable expression.
    # Classify it before contractions or operands become protected spans.
    r"|(?P<restart>(?<![a-z0-9_])(?-i:[IA]) *--? *)(?=(?-i:[IA])(?:['’]| +)[a-z])"
    # A C or F in "5°C-2°C" belongs to the temperature, not a model identifier.
    rf"|{_STRUCTURED}|{_ADDRESS}|(?<!°)(?:{_CODE})",
    re.IGNORECASE | re.ASCII,
)
_BLOCK = re.compile(r"</?(?:p|br|div|li|h[1-6])\b", re.IGNORECASE)
_EXPRESSION = re.compile(r"[a-zA-Z()（）^²³¹⁰⁴-⁹\u0370-\u03ff\U0001D400-\U0001D7FF]|% *[0-9]")


class Literals:
    """Use one private-use character per span, absent from this bounded line."""

    def __init__(self, script: str):
        reserved = set(script)
        self._keys = (chr(i) for i in range(0xE000, 0xF900) if chr(i) not in reserved)
        self._values: dict[str, str] = {}

    def _keep(self, value: str) -> str:
        key = next(self._keys)
        self._values[key] = value
        return key

    def _replace(self, match: re.Match) -> str:
        if match["restart"]:
            return match[0][0] + "…"
        if match["tag"]:
            return "\n" if _BLOCK.match(match[0]) else ""
        if match["inline"]:
            # Retain a code boundary on re-application, even for bare numbers.
            return self._keep("\x60" + match["snippet"] + "\x60")
        if match["link"]:
            return _LITERAL.sub(self._replace, match["label"])
        return self._keep(match[0])

    def protect(self, script: str) -> str:
        text = _LITERAL.sub(self._replace, script)

        def protect_formula(m: re.Match) -> str:
            # Composite expressions can join protected calls or assignments.
            # Apostrophes in "I'm--I'll" belong to speech, not an expression.
            if _EXPRESSION.search(m[0]) or any(c in self._values for c in m[0]):
                value = self.restore(m[0])
                if "'" not in value and "’" not in value:
                    return self._keep(value)
            return m[0]

        return _FORMULA.sub(protect_formula, text)

    def contains_name(self, word: re.Pattern) -> bool:
        # The provider already skips URLs, hostnames, and filesystem paths.
        # A bare filename can also be a dotted member or a config key.
        return any(
            word.search(span) and not span.startswith(("https://", "http://", "www.", "/", "./", "~/"))
            for span in self._values.values()
        )

    def restore(self, text: str) -> str:
        if not self._values:
            return text
        return "".join(self._values.get(c, c) for c in text)
