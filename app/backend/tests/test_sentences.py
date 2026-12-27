"""切句器单测：边界口径、引号保护、指令原子性、流式一致性。

"""

from __future__ import annotations

import random

import pytest

from app.core.sentences import SentenceStream, split_sentences


def texts(sents) -> list[str]:
    return [s.text for s in sents]


# ---------------- 强边界 ----------------


def test_strong_boundary_splits_chinese():
    assert texts(split_sentences("你好。再见！")) == ["你好。", "再见！"]


def test_ascii_period_splits_english():
    assert texts(split_sentences("Hello there. How are you?")) == [
        "Hello there.",
        "How are you?",
    ]


def test_decimal_point_is_not_a_boundary():
    assert texts(split_sentences("圆周率约 3.14 左右。")) == ["圆周率约 3.14 左右。"]


def test_newline_is_a_strong_boundary():
    assert texts(split_sentences("第一行\n第二行")) == ["第一行", "第二行"]


# ---------------- 弱边界：只在「这句太长了」时才断 ----------------


def test_weak_boundary_ignored_while_short():
    """「我……不知道」不该被切开 —— 这正是「拆得太细」的典型。"""
    assert texts(split_sentences("我……不知道。")) == ["我……不知道。"]


def test_short_comma_sentence_stays_whole():
    assert texts(split_sentences("今天天气不错，我们出去走走吧。")) == [
        "今天天气不错，我们出去走走吧。"
    ]


def test_weak_boundary_used_as_safety_valve_when_long():
    long_head = "这是一句很长很长的开场白用来把长度顶过阈值" * 3  # 63 字 > 阈值
    sents = split_sentences(f"{long_head}，然后才是后半句。")
    assert len(sents) == 2
    assert sents[0].text.endswith("，")
    assert sents[1].text == "然后才是后半句。"


# ---------------- 不拆区 ----------------


def test_weak_boundary_disabled_inside_quotes():
    """引号内的长逗号不断句：同样长度放在引号外会断作对照。"""
    inner = "这是一段被引号包住的很长很长的话" * 4  # 64 字 > 阈值
    assert len(split_sentences(f"{inner}，还在外面。")) == 2      # 对照组：会断
    assert len(split_sentences(f"「{inner}，还在引号里」结束。")) == 1  # 引号内不断


def test_weak_boundary_disabled_inside_action_marker():
    """*…* 动作标注内部同样不断句（成对符号的开闭态）。"""
    inner = "她轻轻叹了口气动作标注里的内容也很长" * 4  # 72 字 > 阈值
    assert len(split_sentences(f"{inner}，还在外面。")) == 2   # 对照组
    assert len(split_sentences(f"*{inner}，还在里面*结束。")) == 1


# ---------------- 连写标点 ----------------


def test_consecutive_strong_punctuation_merges_into_previous():
    assert texts(split_sentences("真的吗？！我不信。")) == ["真的吗？！", "我不信。"]


def test_ellipsis_run_merges_into_previous():
    assert texts(split_sentences("你怎么能这样……算了。")) == [
        "你怎么能这样……算了。"
    ]


# ---------------- 硬上限 ----------------


def test_hard_max_len_force_splits():
    sents = split_sentences("啊" * 450)
    assert [len(s.text) for s in sents] == [200, 200, 50]


# ---------------- 指令原子性 ----------------


def test_control_after_sentence_belongs_to_next():
    sents = split_sentences('你好。<|ACT {"expression":{"name":"happy"}}|>再见。')
    assert texts(sents) == ["你好。", "再见。"]
    assert sents[0].cues == []
    assert sents[1].cues[0].offset == 0
    assert sents[1].cues[0].payload['expression']['name'] == 'happy'


def test_control_inside_sentence_keeps_offset():
    sents = split_sentences('前半<|ACT {"expression":{"name":"happy"}}|>后半。')
    assert texts(sents) == ["前半后半。"]
    assert sents[0].cues[0].offset == 2


def test_motion_control_is_atomic():
    sents = split_sentences('<|ACT {"motion":"a,b/1"}|>完成。')
    assert texts(sents) == ['完成。']
    assert sents[0].cues[0].payload == {'motion': 'a,b/1'}


def test_malformed_control_is_not_spoken():
    sents = split_sentences('前面<|ACT 未闭合')
    assert texts(sents) == ['前面']
    assert sents[0].cues == []


def test_stray_angle_bracket_is_literal():
    sents = split_sentences("a < b 是个比较。")
    assert texts(sents) == ["a < b 是个比较。"]


# ---------------- 流式一致性（最关键的性质） ----------------


CASES = [
    "你好。今天过得怎么样？有想聊的事尽管告诉我哦。",
    "Hello there. How are you? Fine, thanks!",
    "我……不知道。也许吧，你说呢？",
    "「引号里的话，很长很长很长很长很长很长很长很长很长很长很长」然后结束。",
    '前半<|ACT {"expression":{"name":"happy"}}|>后半。<|ACT {"motion":"wave/0"}|>挥手。',
    "没有标点的尾巴",
    "真的吗？！我不信。",
    "圆周率约 3.14 左右，够用。",
]


def stream_with(text: str, size: int) -> list[str]:
    st = SentenceStream()
    out = []
    for i in range(0, len(text), size):
        out.extend(st.push(text[i : i + size]))
    out.extend(st.flush())
    return [s.text for s in out]


@pytest.mark.parametrize("case", CASES)
def test_streaming_chunking_invariance(case: str):
    """按任意粒度分片喂入，结果必须与整段一致 —— 流式切句的正确性底线。"""
    whole = texts(split_sentences(case))
    for size in (1, 2, 3, 5, 7, 13):
        assert stream_with(case, size) == whole, f"分片 {size} 与整段不一致"


@pytest.mark.parametrize("case", CASES)
def test_streaming_random_chunking_invariance(case: str):
    """随机分片同样一致（模拟真实 token 到达节奏）。"""
    whole = texts(split_sentences(case))
    rnd = random.Random(20261016)
    for _ in range(12):
        st = SentenceStream()
        out = []
        i = 0
        while i < len(case):
            n = rnd.randint(1, 4)
            out.extend(st.push(case[i : i + n]))
            i += n
        out.extend(st.flush())
        assert [s.text for s in out] == whole


def test_flush_emits_tail():
    st = SentenceStream()
    assert st.push("没有标点的尾巴") == []
    assert texts(st.flush()) == ["没有标点的尾巴"]
    assert st.flush() == []


def test_push_empty_is_noop():
    st = SentenceStream()
    assert st.push("") == []
    assert st.flush() == []


def test_qq_segments_keep_short_replies_and_preserve_paragraph_text():
    from app.services.qq_reply import group_reply

    assert [part.text for part in group_reply(["Hi.", " How are you?"])] == ["Hi. How are you?"]
    text = [
        "Here's the first paragraph with enough context for a standalone message.",
        "\n\nThe second paragraph is a separate thought and keeps its spacing.",
        " It ends here.",
    ]
    segments = group_reply(text)
    assert [p.text for p in segments] == [text[0], (text[1] + text[2]).strip()]
    assert "".join("".join(text)[p.start:p.end] for p in segments) == "".join(text)


def test_qq_segments_do_not_split_code_fence_even_after_sentence_boundaries():
    from app.services.qq_reply import group_reply

    parts = ["Start here.\n\n", "```python\n", "x = 3.14\n", "print(x)\n", "```\n", "End."]
    expected = "```python\nx = 3.14\nprint(x)\n```"
    assert any(expected in p.text for p in group_reply(parts))


@pytest.mark.parametrize("first,second", [
    ("这次我想先把书桌上的材料整理一下，把资料放回手边的盒子里。", "第二件事是把明天要用的笔记单独放在包里。"),
    ("最初に、机の上にある資料を分類して、取り出しやすい順番に並べてみよう。", "それから、明日使うノートだけ別にまとめておくね。"),
])
def test_qq_paragraph_boundaries_survive_arbitrary_model_chunks(first, second):
    from app.services.qq_reply import group_reply

    original = first + "\n\n" + second
    for width in (1, 5, len(original)):
        stream = SentenceStream()
        sentences = [part for n in range(0, len(original), width) for part in stream.push(original[n:n + width])]
        sentences += stream.flush()
        assert [part.text for part in group_reply([sent.raw for sent in sentences])] == [first, second]


@pytest.mark.parametrize("width", [1, 3, 16, 500])
def test_model_boundaries_cut_spoken_text_and_keep_act_offsets(width):
    raw = '先说第一件<momo-break/><|ACT {"expression":null}|>再说第二件。'
    stream = SentenceStream(model_boundaries=True)
    sentences = [part for n in range(0, len(raw), width) for part in stream.push(raw[n:n+width])]
    sentences += stream.flush()
    assert [(part.text, part.starts_segment) for part in sentences] == [
        ("先说第一件", False), ("再说第二件。", True),
    ]
    assert sentences[1].cues[0].offset == 0
    assert sentences[1].cues[0].payload == {"expression":None}
    assert not stream.invalid_boundaries


def test_model_boundaries_preserve_literals_and_ignore_bad_controls():
    stream = SentenceStream(model_boundaries=True)
    raw = '示例 `<momo-break/>`，引用「<momo-break/>」，转义 \\<momo-break/>。<momo-break />接着说。<momo-brea'
    result = [part for char in raw for part in stream.push(char)] + stream.flush()
    rich = "".join(part.raw for part in result)
    assert rich.count("<momo-break/>") == 3
    assert "\\<momo-break/>" not in rich and "<momo-break />" not in rich
    assert rich.endswith("接着说。")
    assert stream.invalid_boundaries
    assert not any(part.starts_segment for part in result)


def test_qq_prefers_model_boundaries_to_heuristics_and_keeps_a_fallback():
    from app.services.qq_reply import group_reply
    parts = ["好。", "晚点见。", "慢慢来。"]
    assert [p.text for p in group_reply(parts, segment_starts={1})] == ["好。", "晚点见。慢慢来。"]
    assert [p.text for p in group_reply(parts)] == ["好。晚点见。慢慢来。"]


@pytest.mark.parametrize("width", [1, 4, 200])
def test_inch_mark_does_not_open_a_quote_and_leak_a_model_boundary(width):
    stream = SentenceStream(model_boundaries=True)
    raw = 'The bracket is 2" wide. <momo-break/> Pick a longer screw.'
    sentences = [part for n in range(0, len(raw), width) for part in stream.push(raw[n:n+width])]
    sentences += stream.flush()
    assert [(part.text, part.starts_segment) for part in sentences] == [
        ('The bracket is 2" wide.', False), ('Pick a longer screw.', True)
    ]


@pytest.mark.parametrize("width", [1, 3, 32, 1000])
def test_quote_state_is_consumed_only_once_per_stream_character(width):
    prefix = "开头「" + "甲" * 63 + "，不切这里」结束，"
    assert stream_with(prefix + "下一句。", width) == [prefix, "下一句。"]


@pytest.mark.parametrize("width", [1, 3, 32, 1000])
def test_chunk_with_late_punctuation_obeys_hard_sentence_limit(width):
    body = "😀" + "字" * 205 + "。"
    assert stream_with(body + "还有一句。", width) == [body[:200], body[200:], "还有一句。"]


@pytest.mark.parametrize("width", [1, 3, 1000])
def test_standalone_semantic_break_after_url_starts_next_qq_message(width):
    from app.services.qq_reply import group_reply

    first = "链接在 https://example.org/a?b=c"
    raw = first + "\n<momo-break/>\n" + "下周见。"
    stream = SentenceStream(model_boundaries=True)
    sentences = [s for i in range(0, len(raw), width) for s in stream.push(raw[i:i+width])] + stream.flush()
    marks = {i for i,s in enumerate(sentences) if s.starts_segment}
    assert [seg.text for seg in group_reply([s.raw for s in sentences], segment_starts=marks)] == [first, "下周见。"]


def test_qq_fallback_checks_next_sentence_before_overfilling_bubble():
    from app.services.qq_reply import group_reply

    first, second, last = "甲" * 39 + "。", "乙" * 39 + "。", "回头见。"
    assert [s.text for s in group_reply([first, second, last])] == [first, second + last]
    assert [s.text for s in group_reply([first, second, last], segment_starts={2})] == [first+second, last]


@pytest.mark.parametrize("tag", ["<|momo-break/>", "<｜momo-break/>", "< momo-break/>"])
def test_channel_noise_never_reaches_spoken_words_or_creates_a_spurious_message(tag):
    for width in (1, 3, 30):
        stream = SentenceStream(model_boundaries=True)
        raw = "看到梯子。" + tag + "在墙边。"
        result = [part for n in range(0,len(raw),width) for part in stream.push(raw[n:n+width])]
        result += stream.flush()
        assert "".join(part.text for part in result) == "看到梯子。在墙边。"
        assert stream.invalid_boundaries and not any(s.starts_segment for s in result)


@pytest.mark.parametrize("width", [1, 2, 7, 64])
def test_fragment_of_message_break_is_not_dialogue_or_an_extra_cue(width):
    # Local chat models can lose the leading angle bracket between two ACTs.
    raw = '前面，momo-break/><|ACT {"expression":{"name":"shy"}}|>有点害羞。'
    stream = SentenceStream(model_boundaries=True)
    sentences = [s for i in range(0, len(raw), width) for s in stream.push(raw[i:i + width])] + stream.flush()
    assert [s.text for s in sentences] == ["前面，有点害羞。"]
    assert stream.invalid_boundaries
    assert [(c.offset, c.payload["expression"]["name"]) for c in sentences[0].cues] == [(3, "shy")]


@pytest.mark.parametrize("width", [1, 2, 7, 64])
def test_similarly_named_literals_and_quoted_fragments_survive(width):
    raw = 'momo 和 momo-break，momo-breakfast，代码 `momo-break/>`，「momo-break/>」和 x-momo-break/>。'
    stream = SentenceStream(model_boundaries=True)
    sentences = [s for i in range(0, len(raw), width) for s in stream.push(raw[i:i + width])] + stream.flush()
    assert ''.join(s.text for s in sentences) == raw
    assert not stream.invalid_boundaries


def test_name_immediately_before_cue_keeps_its_offset_in_streaming_mode():
    stream = SentenceStream(model_boundaries=True)
    chunks = '叫我 momo<|ACT {"expression":{"name":"shy"}}|>就好。'
    parts = [s for ch in chunks for s in stream.push(ch)] + stream.flush()
    assert parts[0].text == '叫我 momo就好。'
    assert parts[0].cues[0].offset == len('叫我 momo')


@pytest.mark.parametrize("literal", [
    "08:05", "08：05：07", "https://example.test:8743/search?q=a!b&x=1",
    "www.Example.test/help?faq=1", "\x60a != b ? fn(1) : -2\x60",
    "\x60\x60\x60js\nconst path = '?';\n\x60\x60\x60",
])
def test_long_stream_keeps_literal_tokens_and_model_breaks(literal):
    first = "甲" * 63 + literal + " 再来。"
    original = first + "<momo-break/>第二条。"
    for width in (1, 2, 3, 7, len(original)):
        stream = SentenceStream(model_boundaries=True)
        result = [s for i in range(0, len(original), width) for s in stream.push(original[i:i+width])]
        result += stream.flush()
        assert [(s.text, s.starts_segment) for s in result] == [(first, False), ("第二条。", True)]
        assert "".join(s.raw for s in result) == first + "第二条。"


def test_unfinished_code_still_obeys_hard_limit_and_resets():
    prefix = "\x60" + "?" * 199
    for width in (1, 7, 300):
        assert stream_with(prefix + "先停。下一句。", width) == [prefix, "先停。", "下一句。"]


def test_normal_colon_still_splits_a_long_caption():
    for first in ["甲" * 61 + "版本2：", "甲" * 61 + "提到 HTTP:"]:
        assert stream_with(first + "另说吧。", 1) == [first, "另说吧。"]
