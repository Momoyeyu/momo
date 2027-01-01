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
# A whole clock question has no click instruction. Keep the longer
# reversal window for fragments, mixed commands and all other uses of 点.
_CLOCK_QUESTION = re.compile(r"(?:请问|你知道)?(?:现在|今天)?是?几点(?:钟)?(?:了|吗)?[?]")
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


# Only recognize an explicit addressee. Never infer speaker identity
# from a voice, or assume every word after "Hey" is a person's name.
_GREETING = r"(?:(?:hey|hi|ok(?:ay)?)[ ,.!:、。]+|k[,、] +)"
_EN_ADDRESS = re.compile(
    rf"(?:(?:{_GREETING}|(?:嘿|喂|你好)[ ,、。!]*)?(?:siri|alexa)\b|"
    rf"{_GREETING}(?:(?:mr|dr|mrs|ms|miss|professor)\.? +[a-z]{{2,24}}|"
    r"alex(?:a|ander|andra)?|alice|bob|charlie|emily|james|lucy|maria|michael|olivia|sarah|sophie|tom|"
    r"mom|mum|dad|grandma|grandpa|sis|bro|google)\b)", re.IGNORECASE | re.ASCII,
)
_CJK_ADDRESS = re.compile(
    r"(?:(?:嘿|喂|你好|ねえ)[,、。!]*)?(?:爸爸|妈妈|爷爷|奶奶|哥哥|姐姐|お[父母]さん|皆さん|"
    r"(?!(?:もも|モモ)さん)[ァ-ヶー]{2,8}さん|小爱同学|小度小度|天猫精灵)"
)
_ADDRESS_BREAK = re.compile(r"^[,、!:.。]+\s*")
# Without punctuation only a clear imperative provides a second cue.
_REQUEST = re.compile(
    r"(?:please +)?(?:play|open|start|stop|pause|resume|call|turn on|turn off|set|send|check|click|"
    r"close|bring|go to|can you|could you|would you)\b|"
    r"请(?:问|你|帮|把|给|开|关|打|停|发|来|稍等)|麻烦你|帮我把|你(?:能|可以)|"
    r"(?:窓|ドア)?を?(?:閉じて|開けて|閉めて)|ちょっと来て", re.IGNORECASE | re.ASCII,
)
_DEVICE_COMMAND = re.compile(r"(?:小爱同学|小度小度|天猫精灵)(?:帮我)?(?:打开|关闭|播放|暂停|设置|拨打|发送|调高|调低)")
_ASIDE = re.compile(
    r"(?:(?:^|[.!。])(?:(?:sorry|no|抱歉|ごめん)[,、]?)?|"
    r"[,、](?:(?:sorry|no|抱歉|ごめん)[,、]?|(?=我不是)))"
    r"(?:i(?:wasn['’]t|wasnot|['’]mnot|amnot)talkingtoyou|"
    r"(?:我)?不是(?:在)?(?:跟|对|和)你说话|(?:君|あなた)に言って(?:ないよ|ない|ません))"
    r"(?:[.!。]*$|[,、])"
)


def _address_tail(text: str) -> str | None:
    """Keep English word boundaries, but ignore spaces inside CJK names."""
    words = " ".join(unicodedata.normalize("NFKC", text).split())
    match = _EN_ADDRESS.match(words)
    if not match:
        words = _compact(words)
        match = _CJK_ADDRESS.match(words)
    return words[match.end():].strip() if match else None


def addressed_elsewhere(text: str, *, previous: str = "") -> bool:
    # A VAD boundary inside a quotation cannot change who is speaking.
    if previous and _governs_next(previous):
        return False
    words = _compact(text)
    if _ASIDE.search(words):
        plain = _compact(_unquoted(text)[0])
        for aside in _ASIDE.finditer(plain):
            if not _MENTION.search(plain[:aside.start()]):
                return True
    tail = _address_tail(text)
    if not tail:
        return False
    request = _ADDRESS_BREAK.sub("", tail)
    if not request or re.match(r"(?:siri|alexa|dad|mom|mum)[ ,]+(?:and|or)\b", request, re.IGNORECASE):
        return False
    if request != tail:
        return True
    if request.rstrip("。.!…").endswith("了") or "的功能" in request:
        return False
    if _REQUEST.match(request):
        return True
    return bool(_DEVICE_COMMAND.match(words) and not request.endswith(("吗", "?")))


_RETRACTION = re.compile(
    r"(?:不对|不是|我(?:刚才)?说错了|等一下|稍等|我是说|違う|いや|ちがう|じゃなくて|"
    r"\b(?:no|i mean|wait|actually|rather)\b)", re.I | re.ASCII,
)
_UNRESOLVED = re.compile(
    r"(?:[。!?,.、…]*(?:我(?:刚才)?说错了|是说|等一下|稍等|wait|sorry|imean|まだ)?[。!?,.、…]*|"
    r".{0,28}(?:ないで|しないでください|ないよ)[。!?,.、…]*)", re.I,
)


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
    r"(?:比如|例如|[他她](?:刚才|刚刚)?说|怎么说|意思是|翻译|例えば|たとえば|word|phrase|sentence|"
    r"(?:she|he|you|i|they)said|translate|quote)$"
)


def _unquoted(text: str) -> tuple[str, bool]:
    """Mask quoted text, including quotations still open at a cut."""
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
    return "".join(plain), bool(stack)


def _clauses(text: str) -> tuple[list[str], bool]:
    plain, quoting = _unquoted(text)
    parts = []
    for part in _BREAK.split(plain):
        word = _compact(part)
        if not word:
            continue
        if parts and _NEGATIVE.fullmatch(parts[-1]):
            parts[-1] += word
        else:
            parts.append(word)
    return parts, quoting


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
    following_name = _address_tail(text)
    if (_governs_next(text) or (following_name is not None and not _ADDRESS_BREAK.sub("", following_name))
            or _compact(text).rstrip("。,!、.") in {"hey", "hi", "喂", "嘿", "ねえ"}):
        return CONTINUATION
    tail = unicodedata.normalize("NFKC", text).strip()
    word = _compact(tail)
    if _BRIEF.fullmatch(word.rstrip("。!?.,、")) and not desktop:
        return 0
    if open_tail(tail) or tail.endswith(("...", ",", "、", "-", ":")):
        return CONTINUATION
    if _CLOCK_QUESTION.fullmatch(word):
        return QUESTION
    if _ACTION.search(tail) or _ACTION.search(word):
        return CONTINUATION
    if tail.endswith("?") or word.rstrip("。!").endswith(("吗", "么", "ですか", "ますか")):
        return QUESTION
    return CONTINUATION if desktop else ORDINARY


def unfinished_aside(text: str) -> bool:
    """Do not turn the remainder of a split aside into an independent order."""
    if text.endswith(("。", "！", "？", "!", ".", "?")) and not open_tail(text):
        return False
    return addressed_elsewhere(text) and not urgent(text)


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
