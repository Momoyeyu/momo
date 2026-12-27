"""Observable speech, protected literals and combinations of dialogue boundaries."""

from itertools import product

import pytest

from app.core.sentences import SentenceStream, split_sentences
from app.services.tts_text import MAX_TEXT, SpeechTooLong, spoken_text


@pytest.mark.parametrize(
    "language,script,expected",
    [
        ("zh", "你好呀，小夏——这回见面啦。", "你好呀，小夏，这回见面啦。"),
        ("zh", "嗯……等等！——真的！？", "嗯，等等！真的？"),
        ("zh", "「你好」——“你好！”", "你好，你好！"),
        ("zh", "明天（周六）再见～", "明天，周六，再见。"),
        ("zh", "我『绝对』不会忘记……", "我绝对不会忘记。"),
        ("zh", "名字里有『——』吗？", "名字里有破折号吗？"),
        ("zh", "“……”表示什么？", "省略号表示什么？"),
        ("zh", "看 **重点** 和 [提示](https://demo.test/a-b)！", "看 重点 和 提示！"),
        ("zh", "小星──先别点。", "小星，先别点。"),
        ("zh", "好好好！！不行？！", "好好好！不行？"),
        ("zh", "### 先别点\n- **不用**改。", "先别点，不用改。"),
        ("zh", "先<b>别点</b><br/>等我一下！", "先别点，等我一下！"),
        ("zh", "我……嗯……就是……想你了。", "我，嗯，就是，想你了。"),
        ("en", "Hey--wait! Don't go...", "Hey, wait! Don't go."),
        ("en", "Mary-Jane’s Wi-Fi — is it on?", "Mary-Jane’s Wi-Fi, is it on?"),
        ("en", "Hold on...that's 3.14, not 31.4.", "Hold on, that's 3.14, not 31.4."),
        ("en", "“Don't stop!” — she said.", "Don't stop! she said."),
        ("en", "Well (maybe).", "Well, maybe."),
        ("ja", "「ねえ――ちょっと……待って！」", "ねえ、ちょっと、待って！"),
        ("ja", "ゲームのあと……コーヒーはいかが？？", "ゲームのあと、コーヒーはいかが？"),
        ("ja", "「―」って何？", "ダッシュって何？"),
    ],
)
def test_spoken_dialogue(language, script, expected):
    assert spoken_text(script, language) == expected
    assert spoken_text(expected, language) == expected


@pytest.mark.parametrize(
    "language,script,expected",
    [
        ("zh", "5 - 3 = 2", "5减3等于2"),
        ("zh", "5-3=2", "5减3等于2"),
        ("zh", "-2.5 - -1 = -1.5", "负2.5减负1等于负1.5"),
        ("zh", "5--2=7", "5减负2等于7"),
        ("zh", "5−2", "5减2"),
        ("zh", "1+2×3=7", "1加2乘以3等于7"),
        ("zh", "-12～-5 ℃", "负12到负5摄氏度"),
        ("zh", "-5--2℃", "负5到负2摄氏度"),
        ("zh", "稍等3-5分钟。", "稍等3到5分钟。"),
        ("zh", "10%～20%，调整了-0.25%。", "百分之10到百分之20，调整了负百分之0.25。"),
        ("zh", "没到3.14%，还差0.5‰。", "没到百分之3.14，还差千分之0.5。"),
        ("zh", "时间：08:05，下午14:00–15:30。", "时间：8点零5分，下午14点到15点30分。"),
        ("zh", "2027/01/05，明天20:07:08。", "2027年1月5日，明天20点零7分零8秒。"),
        ("zh", "2024-02-29 08:30", "2024年2月29日 8点30分"),
        ("zh", "9:00-10:00", "9点到10点"),
        ("zh", "今天-12.5℃，体感−16°F。", "今天负12.5摄氏度，体感负16华氏度。"),
        ("en", "9:30–10:00, 3-5 minutes.", "9:30 to 10:00, 3 to 5 minutes."),
        ("ja", "10時〜12時、3～5分。", "10時から12時、3から5分。"),
        ("ja", "2027/01/05の08:05。", "2027年1月5日の8時5分。"),
    ],
)
def test_contextual_numbers(language, script, expected):
    assert spoken_text(script, language) == expected
    assert spoken_text(expected, language) == expected


@pytest.mark.parametrize("lang", ["zh", "en", "ja"])
def test_technical_text_is_not_dialogue_punctuation(lang):
    for text in (
        "x -- y",
        "a - b",
        "x - 1 = 0",
        "1 - (-2) = 3",
        "2*(5-3)",
        "x -= 3",
        "i--",
        "A--B",
        "GPT-4o",
        "UTF-8",
        "M3-Ultra",
        "Wi-Fi",
        "20-year-old",
        "C++",
        "C#",
        "a_b_c",
        "v1.2.3-beta.1",
        "3.14",
        "1.25e-4",
        "0xA7",
        "192.0.2.5:9000",
        "2001:db8::1",
        "https://docs.example.test/x-2?key=a--b&foo=-3#old",
        "momo@example.test",
        "dev-user+memo@example.test",
        "./src/v1.2/a-b.ts",
        "~/files/a_1/2027-01-05",
        r"C:\projects\test-v1\a_b.txt",
        r"\\server\folder-name\report.csv",
        "--dry-run",
        "-v",
        "--voice-name=momo-v1",
        "items[0]",
        "items[-2]",
        "exit(-1)",
        "\x60echo '2025-03-01' --quiet\x60",
        "\x60\x60\x60js\nconst x = a-- - 3;\n\x60\x60\x60",
        "2027-01-05T09:30:00+08:00",
        "2027-02-29",
        "2025/13/10",
        "25:61",
        "10.0.0",
        "电话 010-12345678",
        "编号 001-003",
        "宽高比 16:09",
        "比分 12:10",
        "3:1",
    ):
        assert spoken_text(text, lang) == text, (lang, text)
        assert text in spoken_text("看 " + text + " ——保留。", lang), (lang, text)


@pytest.mark.parametrize(
    "lang,left,right,pause",
    [
        ("zh", "小星", "先别点。", "，"),
        ("ja", "ねえ", "少し待って。", "、"),
        ("en", "Wait", "I have a question.", ", "),
        ("en", "Hey there", "A moment please.", ", "),
    ],
)
def test_pause_matrix(lang, left, right, pause):
    for dash, count, gap in product("—–―‒─━﹘⸺⸻⎯⏤～〜…⋯", (1, 2, 3, 6), ("", " ")):
        script = left + gap + dash * count + gap + right
        assert spoken_text(script, lang) == left + pause + right, script
    for dash in (" - ", " -- ", " --- ", "...", "…—…", " —— "):
        script = left + dash + right
        assert spoken_text(script, lang) == left + pause + right, script


@pytest.mark.parametrize(
    "language,script",
    [
        ("zh", "你好呀，小夏——这回见着了！上次的 5 - 3 = 2，今天 09:30 来吧……"),
        ("zh", "小星——网址 https://example.test/a-b。我说的是 items[0]。"),
        ("en", "Wait -- I have a question. Are you sure? Don't rush!"),
        ("ja", "ちょっと——待って！10時〜12時、コーヒーはどう？"),
    ],
)
def test_all_two_chunk_splits_leave_sentence_events_and_subtitles_alone(language, script):
    expected = split_sentences(script)
    assert "".join(item.raw for item in expected) == script
    for offset in range(len(script) + 1):
        stream = SentenceStream()
        events = stream.push(script[:offset]) + stream.push(script[offset:]) + stream.flush()
        assert events == expected
        assert [spoken_text(item.text, language) for item in events] == [
            spoken_text(item.text, language) for item in expected
        ]
        assert "".join(item.raw for item in events) == script


def test_silent_and_length_boundaries():
    for script in ["――", " …？！ ", "、、、", "【】", "✨", "<br>", "***", " \n "]:
        assert spoken_text(script, "zh") == ""
    line = "字" * (MAX_TEXT - 1) + "尾"
    assert spoken_text(line, "zh") == line
    with pytest.raises(SpeechTooLong):
        spoken_text(line + "溢", "zh")
    near_limit = "甲" * (MAX_TEXT - 4) + "50%尾"
    assert spoken_text(near_limit, "zh") == near_limit
    assert spoken_text(near_limit, "zh").endswith("尾")


@pytest.mark.parametrize(
    "lang,original,expected",
    [
        ("zh", "再等…-12～-5 ℃的天气。", "再等，负12到负5摄氏度的天气。"),
        ("zh", "下周一-周五，周六—周日。", "下周一到周五，周六到周日。"),
        ("zh", "不是 *3~5%*，是 **10~15%**！", "不是 百分之3到百分之5，是 百分之10到百分之15！"),
        ("zh", "一共￥12.50，还有 €3。", "一共12.50元，还有 3欧元。"),
        (
            "zh",
            "百分数 5%-2%=3% ，10%+5%=15%。",
            "百分数 百分之5减百分之2等于百分之3，百分之10加百分之5等于百分之15。",
        ),
        ("zh", "明天……-3.5°C，记好！", "明天，负3.5摄氏度，记好！"),
        ("zh", "小星——（不要点！）——好不好？", "小星，不要点！好不好？"),
        ("zh", "请保留 <strong>**不要**</strong> 和 <i>一定</i>。", "请保留 不要 和 一定。"),
        ("zh", "小星&mdash;&mdash;等我&hellip;真的？", "小星，等我，真的？"),
        ("zh", "比值 1:10^3，比分 08:15，今早08:15。", "比值 1:10^3，比分 08:15，今早8点15分。"),
        ("zh", "你说的是“—”还是“……”？", "你说的是破折号还是省略号？"),
        ("zh", "文字有 \ue000 和 \ue001，保留 \x60a--b\x60。", "文字有 \ue000 和 \ue001，保留 \x60a--b\x60。"),
        ("zh", "用 5kg - 3kg = 2kg 来解释。", "用 5kg减3kg等于2kg 来解释。"),
        ("zh", "明天「10%～20%」——真高！", "明天百分之10到百分之20，真高！"),
        ("zh", "他叫 momo--我认识他。", "他叫 momo，我认识他。"),
        ("en", "Wait -- I have a question.", "Wait, I have a question."),
        ("en", "Hey there -- A new idea.", "Hey there, A new idea."),
        ("en", "It's slow---I know.", "It's slow, I know."),
        ("en", "Try --flag, a 5-day pass, and items[0].", "Try --flag, a 5-day pass, and items[0]."),
        ("en", "x -- y, 3 - 2 = 1", "x -- y, 3 - 2 = 1"),
        ("ja", "バージョン v1.4.2-beta、今日は10時〜12時。", "バージョン v1.4.2-beta、今日は10時から12時。"),
    ],
)
def test_dialogue_long_tail(lang, original, expected):
    assert spoken_text(original, lang) == expected
    assert spoken_text(expected, lang) == expected


@pytest.mark.parametrize("lang", ["zh", "en", "ja"])
def test_reapplying_rules_after_markup_and_stream_boundaries_is_harmless(lang):
    for edge, body in product(
        ("**", "_", "...", "…", "--", "——", "?", "！！", "（", " ", "\n", "，", "‘", "＞"),
        ("-3", "3~5%", "08:05", "5 - 3", "5-3=2", "x -- y", "3.0e-9", "items[0]", "2027/01/05"),
    ):
        original = f"你好{edge}{body}{edge}回来啦。"
        rendered = spoken_text(original, lang)
        assert rendered.startswith("你好") and rendered.endswith("回来啦。")
        assert spoken_text(rendered, lang) == rendered, (lang, original)


def test_processing_is_bounded_on_awkward_long_inputs():
    for original in (
        "-" * 1999 + "啊",
        "\x60" * 1999 + "文",
        "9" * 2000,
        "! " * 999 + "中",
        "A[" * 1000,
        "-1" * 1000,
        "2027-01-05" * 200,
        "v1.2.0" * 330,
    ):
        line = spoken_text(original, "zh")
        assert line and len(line) <= MAX_TEXT
        assert spoken_text(line, "zh") == line


@pytest.mark.parametrize(
    "lang,script,expected",
    [
        ("zh", "气温从 10℃ 降至 - 5℃。", "气温从 10摄氏度 降至 负5摄氏度。"),
        ("zh", "算一下 2米 - 1米 = 1米。", "算一下 2米减1米等于1米。"),
        ("zh", "倒计时还有 00:15。", "倒计时还有 00:15。"),
        ("zh", "来回 5% - 2% = 3%。", "来回 百分之5减百分之2等于百分之3。"),
        ("zh", "5—3=2，10–3=7。", "5减3等于2，10减3等于7。"),
        ("zh", "今天（周一）10:05到。", "今天，周一，10点零5分到。"),
        ("zh", "今天 ¥10-20，明天 $1-$3。", "今天 10到20元，明天 1到3美元。"),
        ("zh", "电话 010 - 12345678。", "电话 010 - 12345678。"),
        ("zh", "订单号 2027-01-05-123。", "订单号 2027-01-05-123。"),
        ("zh", "备份在 2027-01-05/report.md。", "备份在 2027-01-05/report.md。"),
        ("zh", "请确认 x-- 和 count-- 的值。", "请确认 x-- 和 count-- 的值。"),
        ("zh", "看 foo_bar[0]、obj.items[1]。", "看 foo_bar[0]、obj.items[1]。"),
        ("zh", "请保留 my_var 和 __init__。", "请保留 my_var 和 __init__。"),
        ("zh", "计算（2+3）×4。", "计算（2+3）×4。"),
        ("zh", "检查 /tmp/f--a/雪——雪.log，随后关闭。", "检查 /tmp/f--a/雪——雪.log，随后关闭。"),
        ("zh", "请输入“？！”或“!!”。", "请输入问号感叹号或两个感叹号。"),
        ("en", "I-- I didn't say that.", "I, I didn't say that."),
        ("en", "Write a -> b and x -- y.", "Write a -> b and x -- y."),
        ("ja", "配列の obj.items[0] を見てね。", "配列の obj.items[0] を見てね。"),
    ],
)
def test_protected_meaning_and_grouping(lang, script, expected):
    assert spoken_text(script, lang) == expected


@pytest.mark.parametrize(
    "script,spoken",
    [
        ("看 [文档](https://example.test/api?date=2027-01-05&v=-3)，再来。", "看 文档，再来。"),
        ("用 \x60if (!ok) return -1;\x60 试试。", "用 \x60if (!ok) return -1;\x60 试试。"),
        ("明天 08:05 见。", "明天 8点零5分 见。"),
        ("运行 \x60a != b ? x : -3\x60 ——再说。", "运行 \x60a != b ? x : -3\x60，再说。"),
        ("小夏——这回算是对上了。", "小夏，这回算是对上了。"),
        ("名字里有『——』吗？", "名字里有破折号吗？"),
        (
            "看一下 https://example.test/a?from=2027-01-05&v=-3 这个地址。",
            "看一下 https://example.test/a?from=2027-01-05&v=-3 这个地址。",
        ),
    ],
)
def test_public_tokens_survive_to_the_speech_boundary(script, spoken):
    for width in (1, 2, 7, len(script)):
        stream = SentenceStream(model_boundaries=True)
        captions = [
            s for start in range(0, len(script), width) for s in stream.push(script[start : start + width])
        ] + stream.flush()
        assert [c.text for c in captions] == [script]
        assert [spoken_text(c.text, "zh") for c in captions] == [spoken]


@pytest.mark.parametrize(
    "text,expected",
    [
        ("温度从–5℃回到了0℃。", "温度从负5摄氏度回到了0摄氏度。"),
        ("-0.5至+1.5℃。", "负0.5至正1.5摄氏度。"),
        ("晚点再说——3点前都行。", "晚点再说，3点前都行。"),
        ("日期是 2027/01/05，时间 08:05——09:00。", "日期是 2027年1月5日，时间 8点零5分到9点。"),
        ("日程 2月3日-2月4日。", "日程 2月3日到2月4日。"),
        ("0.5~1.0L，约 5~10 千米。", "0.5到1.0L，约 5到10 千米。"),
        ("日均温度 10 - 15°C。", "日均温度 10到15摄氏度。"),
        ("2025/01/02/tmp", "2025/01/02/tmp"),
        ("路径 /tmp/momo/2026-01-01/a--b.py。", "路径 /tmp/momo/2026-01-01/a--b.py。"),
        ("小星——是你吗……真的？？", "小星，是你吗，真的？"),
        ("数组 obj.items[0]，切片 data[1:3]。", "数组 obj.items[0]，切片 data[1:3]。"),
        ("10:05+08:00", "10:05+08:00"),
        ("去 2026-12-31 至 2027-01-01", "去 2026年12月31日 至 2027年1月1日"),
        ("A -> B，C => D，a--b，x--。", "A -> B，C => D，a--b，x--。"),
    ],
)
def test_numeric_boundaries_next_to_prose(text, expected):
    assert spoken_text(text, "zh") == expected
    assert spoken_text(expected, "zh") == expected


@pytest.mark.parametrize(
    "lang,script,spoken",
    [
        ("en", "I--I'm not sure.", "I, I'm not sure."),
        ("en", "I'm--I'm sure.", "I'm, I'm sure."),
        ("en", "I don't--I won't.", "I don't, I won't."),
        ("en", "I--I think so.", "I, I think so."),
        ("en", "I - I don't know.", "I, I don't know."),
        ("en", "I -- A minute, please!", "I, A minute, please!"),
        ("en", "Team A -- I can help.", "Team A, I can help."),
        ("en", "“Wait”--don't go.", "Wait, don't go."),
        ("en", "Hi --I'm here.", "Hi, I'm here."),
        ("en", "Hello. — You?", "Hello. You?"),
        ("en", "Try '--help' or --version.", "Try --help or --version."),
        ("en", "A -- B, x -- y, x - y", "A -- B, x -- y, x - y"),
        ("zh", "指数是 2^(-1)，还有 2^(-3)。", "指数是 2^(-1)，还有 2^(-3)。"),
        ("zh", "结果是 5元 - 3元。", "结果是 5元减3元。"),
        ("zh", "计算 5% - 2% 。", "计算 百分之5减百分之2。"),
        ("zh", "只涨了 1% - 3%。", "只涨了 百分之1到百分之3。"),
        ("zh", "明天–3℃，后天晴。", "明天负3摄氏度，后天晴。"),
        ("zh", "今晚——3℃，明天——5℃。", "今晚，3摄氏度，明天，5摄氏度。"),
        ("zh", "总价 $5.25，10件。", "总价 5.25美元，10件。"),
        ("zh", "编号是 2027-01-01，别搞错。", "编号是 2027-01-01，别搞错。"),
        ("zh", "输入 12:30:00-08:00。", "输入 12:30:00-08:00。"),
    ],
)
def test_no_operator_or_contraction_lost_at_token_edges(lang, script, spoken):
    assert spoken_text(script, lang) == spoken
    assert spoken_text(spoken, lang) == spoken


@pytest.mark.parametrize(
    "script,expected",
    [
        ("12°C-15°C，5°F-8°F", "12摄氏度到15摄氏度，5华氏度到8华氏度"),
        ("5°C-2°C=3°C", "5摄氏度减2摄氏度等于3摄氏度"),
        ("-12.5°C--10.5°C", "负12.5摄氏度到负10.5摄氏度"),
        ("预计 - 12℃～- 5℃", "预计 负12摄氏度到负5摄氏度"),
        ("温度-12℃--5℃", "温度负12摄氏度到负5摄氏度"),
        ("3℃--2℃", "3摄氏度到负2摄氏度"),
        ("计算 x - y = -1。", "计算 x - y = -1。"),
        ("a = b - c", "a = b - c"),
        ("q = foo() - 1", "q = foo() - 1"),
        ("foo(-10) - bar(1)", "foo(-10) - bar(1)"),
        ("函数 f(x) = x - 1", "函数 f(x) = x - 1"),
        ("x - y == z", "x - y == z"),
        ("10 - y = 3", "10 - y = 3"),
        ("主题叫《——》吗？", "主题叫破折号吗？"),
        ("你说的『−』是数学符号吗？", "你说的负号是数学符号吗？"),
        ('去看 [文档](https://example.test/help?x=-1 "帮助")。', "去看 文档。"),
        ("小星−−先等等。", "小星，先等等。"),
        ("小星‐‐先等等。", "小星，先等等。"),
        ("小星‑‑先等等。", "小星，先等等。"),
        ("Wi‑Fi 和 GPT‐4o", "Wi‑Fi 和 GPT‐4o"),
        ("a − b = 1", "a − b = 1"),
        ("降到 - 5°C，还是-5℃。", "降到 负5摄氏度，还是负5摄氏度。"),
    ],
)
def test_technical_atoms_do_not_hide_adjacent_operators(script, expected):
    assert spoken_text(script, "zh") == expected
    assert spoken_text(expected, "zh") == expected


@pytest.mark.parametrize(
    "lang,script,reading",
    [
        ("zh", "小夏···先等等！", "小夏，先等等！"),
        ("zh", "听我说· · ·再等等。", "听我说，再等等。"),
        ("zh", "你说的“···”是省略号吗？", "你说的省略号是省略号吗？"),
        ("zh", "让·皮埃尔······等等。", "让·皮埃尔，等等。"),
        ("en", "Wait•••I'm here.", "Wait, I'm here."),
        ("ja", "アイス・コーヒー・・・お願い。", "アイス・コーヒー、お願い。"),
        (
            "zh",
            "请看 \x60a···b\x60 和 https://example.test/a···b。",
            "请看 \x60a···b\x60 和 https://example.test/a···b。",
        ),
        ("zh", "今天零下-5℃，明天零下 -3 度。", "今天零下5摄氏度，明天零下3 度。"),
        ("zh", "值为负-0.25，下降百分之10%。", "值为负0.25，下降百分之10。"),
        ("zh", "百分之10%～20%，千分之2‰。", "百分之10到百分之20，千分之2。"),
        ("zh", "负数 -5.5，正负-2。", "负数 负5.5，正负-2。"),
        ("zh", "2·3=6，3.14 和 3·15。", "2乘以3等于6，3.14 和 3·15。"),
    ],
)
def test_repeated_dots_and_redundant_signs(lang, script, reading):
    assert spoken_text(script, lang) == reading
    assert spoken_text(reading, lang) == reading


@pytest.mark.parametrize(
    "source",
    [
        "list[items[0]][1]",
        "momo.options[flags[1]]",
        "call(foo(a), bar(-1))",
        "v = foo(bar(1))",
        "函数 f(g(x)) = 1",
        '数据 {"values":[-1,2],"ok":true}',
        'JSON {"momo":"x--x","sample":"hi...","n":-1}',
        "int main() { return -1; }",
        "x1 - x2 = y2",
        "2² - 1 = 3",
        "3 ^ 2 = 9",
        "x² - y² = 0",
        "𝑎 - 𝑏 = 1",
        "Δt - Δt0",
        "a % 2 = 1",
        "5 % 2 = 1",
    ],
)
def test_composite_literals_survive_inline_and_in_running_text(source):
    for lang in ("zh", "en", "ja"):
        assert spoken_text(source, lang) == source
        assert source in spoken_text("保留 " + source + " ——先别改。", lang)


@pytest.mark.parametrize(
    "script,reading",
    [
        ("名字里有 —— 吗？", "名字里有破折号吗？"),
        ("那个符号 —— 怎么读？", "那个符号破折号怎么读？"),
        ("名字里有——星星吗？", "名字里有，星星吗？"),
        ("我记得有——等一下。", "我记得有，等一下。"),
        ("你还有——吗？", "你还有，吗？"),
        ("可以在 \x60momo[0]\x60 里用 —— 吗？", "可以在 \x60momo[0]\x60 里用破折号吗？"),
        ("名字里有『——』吗？", "名字里有破折号吗？"),
        ("她说，破折号“——”就可以。", "她说，破折号就可以。"),
    ],
)
def test_explicit_mentions_of_unquoted_dashes(script, reading):
    assert spoken_text(script, "zh") == reading
