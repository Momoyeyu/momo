"""Local microphone endpoint policy. Timing hints here cannot authorize actions."""

from __future__ import annotations

import re
import unicodedata

# Additional quiet time after the 352 ms VAD endpoint. A second onset can
# trail the next spoken sample by another 100–200 ms.
CONTINUATION = .80
ORDINARY = .32
QUESTION = .08
_ENDS_OPEN = re.compile(
    r"(?:那个|这个|名字叫?|我叫|名叫|然后|还有|或者|等我|要不|不对|先别|不要|别|把|给|叫|"
    r"打开|选择|输入|前往|(?:^|\b)(?:the|a|an|to|of|and|or|my|called|name is|not|no|i mean|but|for|from|in|with)|"
    r"の|に|は|を|と|が|から|けど|えっと|あの|まだ|絶対に|違う|じゃなくて)$", re.I | re.ASCII,
)
_ACTION = re.compile(
    r"点击?|按|打[开開]|关闭|删除|移除|选|输入|写入|粘贴|发送|提交|确认|保存|执行|修改|操作|"
    r"\b(?:click|tap|press|choose|select|open|close|remove|delete|type|write|enter|send|submit|"
    r"save|pay|transfer|install|run|change|paste|check|confirm|cancel)\b|"
    r"押|開|消|閉|削除|クリック|選択|送信|実行|入力|保存|決定|操作", re.I | re.ASCII,
)
# Only skip the continuation and spelling delay. The client checks the
# entire confirmed sentence (including quotations) before handing back.
_STOP = re.compile(
    r"(?:^|[,、。!?.;]|不对|稍等|等一下|違う|いや|momo|(?:no)?wait|actually)(?:momo)?(?:"
    r"(?:(?:请|先|马上|立刻|现在){0,2}(?:停{1,3}|停止(?:操作|输入|控制|协助|点击)?|停下|停一下|停手|住手|"
    r"取消(?:操作|指令)?|(?:别|不要)(?:再)?(?:动|输入|操作|点(?:击)?|按)"
    r"(?:(?:这|那)个|这里|那里|它|(?:删除|发送|确定|确认|提交|保存)(?:按钮)?)?(?:了)?)(?:吧)?)|"
    r"(?:hey)?(?:momo)?(?:please)?(?:stop(?:clicking|typing|it)?(?:rightnow|now)?|handsoff|cancel(?:that|it)?|"
    r"(?:don['’]t|donot)(?:click|press)(?:it|that|this|there|delete)?)(?:please)?|"
    r"(?:もう|まだ|いったん|一旦|ちょっと|今すぐ|今は)?(?:絶対に)?(?:操作を)?(?:やめて|止めて|待って|ストップ|"
    r"キャンセル|中止(?:して)?|クリックしないで|押さないで|触らないで)(?:ください|下さい|くれる|ね)?)"
    r"(?=[,、。!?.;]|$)", re.I,
)
_BRIEF = re.compile(r"嗯+|哦+|好(?:的|啊)?|是的|对|可以|はい|うん|いいえ|yeah|yes|okay|ok|uh-huh", re.I)
_REPAIR = re.compile(
    r"^(?:不对|不是|别|先别|先不|不要|我说错了|我是说|等一下|稍等|停|取消|"
    r"(?:no|wait|stop|don't|don’t|do not|i mean|actually|cancel)\b|違う|ちがう|いや|まだ|やめて|やっぱり)",
    re.I | re.ASCII,
)


# Only explicit vocatives are evidence of a different addressee. No
# speaker identity or authority is inferred from a name or a voice.
_OTHER = re.compile(
    r"^(?:(?:(?:hey|ok(?:ay)?|hi|嘿|喂|你好|ねえ)[ ,、]*)?"
    r"(?:siri|alexa|小爱同学|小度小度|天猫精灵|(?:爸爸|妈妈|爷爷|奶奶|哥哥|姐姐)|お[父母]さん)"
    r"|(?:hey|ok(?:ay)?) +google|(?:hey|hi) +(?:mom|mum|dad|grandma|grandpa|sis|bro)"
    r"|(?:ねえ[、, ]*)?(?!(?:もも|モモ)さん)[ァ-ヶー]{2,8}さん)"
    r"\s*[,、!。.]\s*\S", re.I | re.ASCII,
)
# Require positive evidence of a name, not "hey" + any token. ASR
# capitalization varies, so plain title case is insufficient on its own.
_NAMED_GREETING = re.compile(
    r"^(?:hey|hi)\s+(?:(?:mr|dr|mrs|ms|miss|professor)\.?\s+[a-z]{2,24}"
    r"|alex(?:a|ander|andra)?|alice|bob|charlie|emily|james|lucy|maria|michael|olivia|sarah|sophie|tom)"
    r"\s*[,!。.]\s*\S", re.I | re.ASCII,
)
_RETRACTION = re.compile(
    r"(?:不对|不是|我(?:刚才)?说错了|等一下|稍等|我是说|違う|いや|ちがう|じゃなくて|"
    r"\b(?:no|i mean|wait|actually|rather)\b)", re.I | re.ASCII,
)
_UNRESOLVED = re.compile(
    r"(?:[。!?,.、…]*(?:我(?:刚才)?说错了|是说|等一下|稍等|wait|sorry|imean|まだ)?[。!?,.、…]*|"
    r".{0,28}(?:ないで|しないでください|ないよ)[。!?,.、…]*)", re.I,
)


def addressed_elsewhere(text: str) -> bool:
    """Keep an explicit aside local. A bare name is not a vocative."""
    words = unicodedata.normalize("NFKC", text).strip()
    return bool(_OTHER.match(words) or _NAMED_GREETING.match(words))


def unresolved_change(previous: str, text: str) -> bool:
    """A retraction with no clear replacement cannot authorize earlier work."""
    if urgent(text):
        return False
    words = unicodedata.normalize("NFKC", text)
    for restart in _RETRACTION.finditer(words):
        before = previous + " " + words[:restart.start()]
        if ((_ACTION.search(before) or _ACTION.search(_compact(before)))
                and _UNRESOLVED.fullmatch(_compact(words[restart.end():]))):
            return True
    return False


def _compact(text: str) -> str:
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text)).casefold()


_QUOTES = {"“":"”", "‘":"’", "「":"」", "『":"』", '"':'"', "'":"'", "`":"`"}
_BREAK = re.compile(r"[,、。.!?;\n]+")
_NEGATIVE = re.compile(r"(?:please)?(?:donot|don['’]t|not|never)(?:ever)?|(?:请)?(?:先)?(?:不要|别)(?:再)?")
_MENTION = re.compile(
    r"(?:比如|例如|他说|她说|怎么说|意思是|翻译|例えば|たとえば|word|phrase|sentence|"
    r"(?:she|he|you|i|they)said|translate|quote)$"
)


def _clauses(text: str) -> tuple[list[str], bool]:
    """Ignore quoted stops, including quotations still open at a cut."""
    text = unicodedata.normalize("NFKC", text)
    stack, plain = [], []
    for i, char in enumerate(text):
        apostrophe = (
            char in "'’" and 0 < i < len(text) - 1
            and all(c.isascii() and c.isalpha() for c in (text[i-1], text[i+1]))
        )
        if not apostrophe and stack and stack[-1] == char:
            stack.pop()
        elif not apostrophe and char in _QUOTES:
            if not stack:
                plain.append("□")
            stack.append(_QUOTES[char])
        elif not stack:
            plain.append(char)
    parts = []
    for part in _BREAK.split("".join(plain)):
        word = _compact(part)
        if not word:
            continue
        if parts and _NEGATIVE.fullmatch(parts[-1]):
            parts[-1] += word
        else:
            parts.append(word)
    return parts, bool(stack)


def urgent(text: str) -> bool:
    parts, _ = _clauses(text)
    return any(_STOP.search(part) and (i == 0 or not _MENTION.search(parts[i-1]))
               for i, part in enumerate(parts))


def _governs_next(text: str) -> bool:
    parts, quoting = _clauses(text)
    return quoting or bool(parts and (_NEGATIVE.fullmatch(parts[-1]) or _MENTION.search(parts[-1])))


# SenseVoice sometimes renders the /osa/ of 押さないで as 幼さ.
# This is only a reason to check audio, never a dictionary substitution.
_SUSPECT = re.compile(r"(?P<before>.*?)(?P<lead>まだ|今は|絶対に)幼さ?ないで(?P<polite>ください)?$")


def may_need_context(text: str) -> bool:
    return bool(re.search(r"(?:押|削除|クリック|違う|まだ|絶対に|今は)", _compact(text)))


def negative_lead(text: str) -> tuple[str, str] | None:
    if "幼" not in text or urgent(text) or any(c in text for c in _QUOTES):
        return None
    words = _BREAK.sub("", _compact(text))
    match = _SUSPECT.fullmatch(words)
    if not match or not re.search(r"(?:^|違う|ちがう|いや|やっぱり)$", match["before"]):
        return None
    return match["before"], match["lead"] + "押さないで" + (match["polite"] or "")


def confirmed_stop(lead: tuple[str, str], result: str) -> str | None:
    # Only an independent decode of the *entire* phrase, with all other
    # words identical, can supply a stop. It never goes to chat.
    before, stop = lead
    if _BREAK.sub("", _compact(result)) == before + stop:
        return stop
    return None


def open_tail(text: str) -> bool:
    tail = text.rstrip("。!?,.、;…！？ ，")
    return bool(_ENDS_OPEN.search(tail) or _ENDS_OPEN.search(_compact(tail)))


def patience(text: str, *, desktop: bool) -> float:
    """Preserve time to finish an object or reverse an instruction."""
    if urgent(text):
        return 0
    if _governs_next(text):
        return CONTINUATION
    tail = unicodedata.normalize("NFKC", text).strip()
    word = _compact(tail)
    if _BRIEF.fullmatch(word.rstrip("。!?.,、")) and not desktop:
        return 0
    if open_tail(tail) or tail.endswith(("...", ",", "、", "-", ":")):
        return CONTINUATION
    if _ACTION.search(tail) or _ACTION.search(word):
        return CONTINUATION
    if tail.endswith("?") or word.rstrip("。!").endswith(("吗", "么", "ですか", "ますか")):
        return QUESTION
    return CONTINUATION if desktop else ORDINARY


def revises(previous: str, following: str) -> bool:
    """A reversal must not turn a pending desktop action into a live command."""
    if _governs_next(previous):
        return False
    return urgent(following) or bool(
        (_ACTION.search(previous) or _ACTION.search(_compact(previous)))
        and (_REPAIR.search(following) or _REPAIR.search(_compact(following)))
    )


def join_parts(parts: list[str]) -> str:
    """Remove only a synthetic endpoint after an open clause. Keep repetitions."""
    result = ""
    for part in parts:
        if not result:
            result = part
            continue
        if result[-1] in ".。" and open_tail(result):
            result = result[:-1].rstrip()
        separator = " " if result and (result[-1].isascii() or part[0].isascii()) else ""
        result += separator + part
    return result
