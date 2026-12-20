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


class ReplyProgress:
    """One QQ turn may resolve a quote, inspect media, save, list, preview and send.

    Only a new operation with a completed broker receipt earns a continuation.
    Repeated reads and rejected actions consume the original allowance.
    """

    def __init__(self):
        self._steps = set()
        self._allowance = 3

    def advanced(self, name, args, response):
        if (not self._allowance or name not in {'qq_read', 'qq_manage', 'qq_send'}
            or not isinstance(response, dict) or response.get('ok') is False):
            return False
        receipt = response.get('receipt')
        if not isinstance(receipt, dict) or receipt.get('status') not in {'completed', 'delivered'}:
            return False
        operation = (name, args.get('operation') if name != 'qq_send' else None)
        if not isinstance(operation[1], (type(None), str)) or operation in self._steps:
            return False
        self._steps.add(operation)
        self._allowance -= 1
        return True

    @property
    def active(self):
        return bool(self._steps)


FINAL_REPLY = (
    "End the current QQ turn using only confirmed results. No more tools are available in this step. "
    "Send only the requested final text. Do not repeat an attachment or message that was already delivered. "
    "Do not claim that an unfinished or uncertain operation succeeded."
)
