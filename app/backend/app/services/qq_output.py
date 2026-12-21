"""QQ presentation projection; the model's working messages stay inside its turn."""
import re


_TAG = re.compile(r"<(/?)(think|analysis|thinking|reasoning)\s*>", re.IGNORECASE)
_QUOTES = {"`": "`", "「": "」", "『": "』", "“": "”", '"': '"', "'": "'"}


def recipient_text(text: str) -> str:
    """Drop private blocks anywhere in a settled reply, preserving quoted tag examples."""
    public, stack, start = [], [], 0
    for tag in _TAG.finditer(text):
        left, right = tag.span()
        if left and _QUOTES.get(text[left - 1]) == text[right:right + 1]:
            continue  # An individually quoted tag such as `<think>` is literal.
        name = tag[2].lower()
        if tag[1]:
            if not stack or name != stack.pop():
                return ""  # Ambiguous boundary. Do not expose a provisional reply.
            if not stack:
                start = right
        else:
            if not stack:
                public.append(text[start:left])
            stack.append(name)
    if not public:
        return text
    if not stack:
        public.append(text[start:])
    return "".join(public).strip()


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
