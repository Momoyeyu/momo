"""QQ presentation projection; the model's working messages stay inside its turn."""
import re


_PRIVATE_TAG = re.compile(r"<(/?)(think|analysis)>", re.IGNORECASE)


_PREFIX = re.compile(r"\s*<(think|analysis)>", re.IGNORECASE)


def recipient_text(text: str) -> str:
    """Some compatible providers encode a leading reasoning block in plain content."""
    start = 0
    while True:
        opening = _PREFIX.match(text, start)
        if not opening:
            return text[start:].lstrip() if start else text
        stack = [opening[1].lower()]
        for tag in _PRIVATE_TAG.finditer(text, opening.end()):
            name = tag[2].lower()
            if not tag[1]:
                stack.append(name)
            elif name != stack.pop():
                return ""
            if not stack:
                start = tag.end()
                break
        else:
            # Unterminated private output has no audience-facing suffix.
            return ""
