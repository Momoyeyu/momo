"""流式切句：把 LLM 增量输出切成「可朗读的句子」+ 句内指令。

**唯一口径**：切句只在这里做一次（前端原来的 `chat/sentences.ts` 已删）。
后端既能真流式（逐 token 喂），也能整段喂（非流式调用时一次 push 全文），
两种喂法结果必须一致 —— 有专门的测试断言这条性质。

边界规则（见本文件底部的边界规则说明）：

    强边界    。！？!? 与换行；英文句点单独判定（见 _period_breaks）
    弱边界    ，、；;：: 与 …  —— 仅当**当前句已达 weak_min_len**才断，
              它是「这句太长了」的安全阀，不是默认切点
    不拆区    反引号代码、网址内部与时间字段。引号、括号与 * 动作标注内部不按弱边界拆分
    硬上限    达到 hard_max_len 强制断句，避免超长段拖垮 TTS 与字幕
    合并      连写强标点（……、？！）并入上一句，不单独成句

取舍：断句点要**看到下一个字符**才封句（下一个字符若是标点/收尾引号，就连着一起收）。
代价是每句晚一个 token 落账（几十毫秒）；换来的是「同一段文本按任意粒度分片喂入，
结果必须一致」这条性质 —— 没有它，流式切句会随分片边界抖出不同结果。

ACT 控制在切句前剥离，记录纯台词码点位置；字幕与语音不含控制内容。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field, replace

from .performance import ActStream
from .reply_boundaries import Boundary, ReplyBoundaries

#: 强边界：遇即断句（英文句点单独判定）。
STRONG = set("。！？!?\n")
#: 弱边界：语气停顿，只在句子已经偏长时才作为安全阀断开。
WEAK = set("，、；;：:…")
#: 成对符号：进入内部后弱边界失效（按住嵌套深度）。
PAIRS = {"「": "」", "『": "』", "“": "”", "‘": "’", "（": "）", "(": ")", "【": "】", "[": "]"}
CLOSERS = set(PAIRS.values())
#: 动作标注 *…*（开闭同符，用开关状态计）。
STAR = "*"
# The final character is still undecided when an SSE delta ends at a
# colon or '?'. Only inspect the current caption (bounded by HARD_MAX_LEN).
_URL = re.compile(r"""(?:https?://|ftp://|www\.)[^\s<>"，。！？；、（）「」\]]*$""", re.I)
_SCHEME = re.compile(r"(?:https?|ftp)$", re.I)
_TICKS = re.compile(r"\x60+")
#: 所有标点（判定「这句只有标点」时用）。
PUNCT = STRONG | WEAK | set("」』”’。.,")

#: 弱边界生效所需的最小句长。「拆得太细」的直接旋钮：调大 = 更愿意攒成一句。
WEAK_MIN_LEN = 60
#: 硬上限：超过即强制断句。
HARD_MAX_LEN = 200
@dataclass(frozen=True)
class Cue:
    offset: int
    payload: dict


@dataclass
class Sentence:
    """一个可朗读单元：剥离指令后的正文 + 句内指令。"""

    text: str
    cues: list[Cue] = field(default_factory=list)
    raw: str = field(default="", compare=False)
    starts_segment: bool = False


def _period_breaks(acc: str, i: int) -> bool | None:
    """英文句点是否断句。True/False 明确，None 表示「还需后续字符才能判断」。

    规则刻意从简（不引入缩写词典）：前一个字符不是数字，且其后是
    空白 + 大写/引号/结尾，或直接跟大写字母/引号/非拉丁字符。
    """
    if i > 0 and acc[i - 1].isdigit():
        return False
    nxt = acc[i + 1 : i + 9]  # The same bounded lookahead for streamed and complete replies.
    if not nxt:
        return None  # 最后一个字符是 "."：等下个增量（flush 时按结尾收尾）
    j = 0
    while j < len(nxt) and nxt[j] in " \t":
        j += 1
    if j >= len(nxt):
        return None if len(nxt) < 8 else True  # 后面只剩空白：等一会儿，等太久就先断
    after = nxt[j]
    if after.isupper() or after in CLOSERS or after in "\"'":
        return True
    if not after.isascii():
        return True  # 中日文没有大小写：句点后跟汉字假名也算新句
    return False


class SentenceStream:
    """增量喂入原始文本（含指令），产出成句。"""

    def __init__(
        self, weak_min_len: int = WEAK_MIN_LEN, hard_max_len: int = HARD_MAX_LEN,
        *, model_boundaries: bool = False
    ) -> None:
        if hard_max_len < 1:
            raise ValueError("hard_max_len must be positive")
        self.weak_min_len = weak_min_len
        self.hard_max_len = hard_max_len
        self._act = ActStream()
        self._boundaries = ReplyBoundaries() if model_boundaries else None
        self.invalid_boundaries = False
        self._started = False
        self._starts_segment = False
        self._scan = 0  # Index of the first character whose boundary is still undecided.
        self._acc = ""  # 已剥离指令、尚未成句的正文
        self._cues: list[Cue] = []  # 正文上的指令（offset 相对 _acc 起点）
        self._stack: list[str] = []  # 成对符号嵌套状态
        self._star = False
        self._ticks = 0

    # ---------- 对外 ----------

    def push(self, delta: str) -> list[Sentence]:
        return self._consume(self._act.push(delta))

    def _consume(self, tokens: list[str | dict]) -> list[Sentence]:
        out = []
        for token in tokens:
            if isinstance(token, str):
                out.extend(self._consume_boundaries(self._boundaries.push(token)) if self._boundaries else self._feed(token))
            else:
                # An ACT tag terminates any held fragment (e.g. the name
                # "momo"). Its letters precede the cue even in a byte stream.
                if self._boundaries:
                    out.extend(self._consume_boundaries(self._boundaries.push("", final=True)))
                self._cues.append(Cue(offset=len(self._acc), payload=token))
        return out

    def _consume_boundaries(self, tokens: list[str | Boundary]) -> list[Sentence]:
        out = []
        for token in tokens:
            if isinstance(token, str):
                out.extend(self._feed(token))
            elif token == Boundary.INVALID:
                self.invalid_boundaries = True
            else:
                out.extend(self._drain(final=True))
                self._starts_segment = self._started
        return out

    @property
    def preview_starts_segment(self) -> bool:
        return self._starts_segment

    def preview(self) -> str:
        """Unsealed visible text, with partial action tags still held by ActStream."""
        return self._acc

    def finish_model_output(self) -> list[Sentence]:
        """Close control tokens at a provider round boundary without sealing prose."""
        out = self._consume(self._act.flush())
        if self._boundaries:
            out.extend(self._consume_boundaries(self._boundaries.push("", final=True)))
        return out

    def flush(self) -> list[Sentence]:
        out = self.finish_model_output()
        out.extend(self._drain(final=True))
        if self._cues:
            out.append(Sentence(text='', cues=[replace(c, offset=0) for c in self._cues]))
            self._cues = []
        return out

    # ---------- 正文切句 ----------

    def _feed(self, text: str) -> list[Sentence]:
        out = []
        start = 0
        while start < len(text):
            end = min(len(text), start + self.hard_max_len - len(self._acc))
            self._acc += text[start:end]
            out.extend(self._drain(final=False))
            start = end
        return out

    def _drain(self, final: bool) -> list[Sentence]:
        out: list[Sentence] = []
        i = self._scan
        while i < len(self._acc):
            ch = self._acc[i]
            if ch == "\x60" and (not i or self._acc[i - 1] != "\\"):
                end = _TICKS.match(self._acc, i).end()
                if end == len(self._acc) and not final:
                    break
                if not self._ticks:
                    self._ticks = end - i
                elif end - i == self._ticks:
                    self._ticks = 0
                i = end
                continue
            if self._ticks:
                i += 1
                continue
            if ch in PAIRS:
                self._stack.append(PAIRS[ch])
                i += 1
                continue
            if ch in CLOSERS:
                if self._stack and self._stack[-1] == ch:
                    self._stack.pop()
                i += 1
                continue
            if ch == STAR:
                self._star = not self._star
                i += 1
                continue

            verdict = self._boundary_at(i)
            if verdict is None:
                break  # 需更多字符才能判断（如句末的 "."），留到下次
            if verdict:
                # 断句点后可能还有连写标点或收尾引号（？！、……、」。）：
                # **必须看到下一个字符才决定**，否则同一段文本按不同粒度喂入
                # 会切出不同结果（这是流式切句的正确性底线）。
                if i + 1 >= len(self._acc):
                    if not final:
                        break  # 边界正好在缓冲末尾：留到下个增量
                elif self._acc[i + 1] in PUNCT:
                    i += 1  # 连写：把断点让给后面那个标点
                    continue
                s = self._seal(i + 1)
                if s is not None:
                    out.append(s)
                i = 0
                continue
            i += 1

        self._scan = i
        if final or len(self._acc) == self.hard_max_len:
            s = self._seal(len(self._acc))
            if s is not None:
                out.append(s)
        return out

    def _boundary_at(self, i: int) -> bool | None:
        """位置 i 的字符是否构成断句点。None = 还不能判断。"""
        ch = self._acc[i]
        # Keep clock fields, URL queries, protocols and ports in one caption.
        # A trailing "?" before whitespace is still a normal sentence ending.
        if ch in "?!.:：" and i:
            following = self._acc[i + 1:i + 2]
            if not following:
                return None
            if ch in ":：" and self._acc[i - 1].isdigit() and following.isdigit():
                return False
            if ch == ":" and following == "/" and _SCHEME.search(self._acc, 0, i):
                return False
            if not following.isspace() and _URL.search(self._acc, 0, i + 1):
                return False
        if ch == ".":
            return _period_breaks(self._acc, i)
        if ch in STRONG:
            return True
        if ch in WEAK:
            if self._stack or self._star:
                return False  # 引号/括号/动作标注内部不断
            return i + 1 >= self.weak_min_len
        return False

    def _seal(self, pos: int) -> Sentence | None:
        """把 _acc[:pos] 封成一句；指令按偏移归入，剩余部分留待下一句。"""
        head = self._acc[:pos]
        text = head.strip()
        lead = len(head) - len(head.lstrip())
        mine: list[Cue] = []
        keep: list[Cue] = []
        for d in self._cues:
            if d.offset < pos:
                mine.append(replace(d, offset=max(0, d.offset - lead)))
            else:
                keep.append(replace(d, offset=d.offset - pos))
        self._cues = keep
        self._acc = self._acc[pos:]
        self._scan = 0
        # 断句后重置嵌套状态：未闭合的引号不应永久压制断句
        self._stack = []
        self._star = False
        self._ticks = 0
        if not text:
            return Sentence(text="", cues=[replace(c, offset=0) for c in mine]) if mine else None
        start = self._starts_segment
        self._starts_segment = False
        self._started = True
        return Sentence(text=text, cues=[d for d in mine if d.offset <= len(text)], raw=head, starts_segment=start)


def split_sentences(text: str) -> list[Sentence]:
    """整段切句（测试与离线校验用）；结果与逐块 push + flush 完全一致。"""
    st = SentenceStream()
    out = st.push(text)
    out.extend(st.flush())
    return out
