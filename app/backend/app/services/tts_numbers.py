"""Speak explicit dates, clocks, units and arithmetic in otherwise plain dialogue."""

from __future__ import annotations

import re
from datetime import date

# Plain digits and decimals are already handled by the voice. Supply only the
# distinctions that get lost when an engine changes ':' to ',' or '～' to '-'.
_NUMBER = r"[0-9]{1,12}(?:\.[0-9]{1,12})?"
_SIGN = r"[+＋\-−－﹣]?"
_START = r"(?<![a-zA-Z0-9_./+\-])(?<![0-9]:)"
_END = r"(?![a-zA-Z0-9_]|[.:/][0-9])"
_JOIN = {"zh": "到", "ja": "から", "en": " to "}
_SEP = r"(?:——|[-－–—―~～〜])"
_DATE = r"[0-9]{4}[-/][0-9]{1,2}[-/][0-9]{1,2}"
_TIME = r"[0-9]{1,2}[:：][0-9]{2}(?:[:：][0-9]{2})?"
_YMD = r"(?:[0-9]{4}年)?[0-9]{1,2}月[0-9]{1,2}日"
_DATED_RANGE = re.compile(rf"({_YMD}) *{_SEP} *({_YMD})")
_CALENDAR = re.compile(
    rf"{_START}(?P<first>{_DATE}|{_TIME})(?: *{_SEP} *(?P<last>{_DATE}|{_TIME}))?{_END}(?![\^/\\]|\+[0-9]{{2}}:[0-9]{{2}})"
)
_NOT_CLOCK = re.compile(
    r"(?:比分|比例|比率|宽高比|配比|比值|分辨率|战绩|スコア|比|倒计时|计时器|用时|时长|耗时|会议号|编号)"
    r" *(?:为|是|还有|剩余|剩下|还剩|[:：])? *$"
)
_WEEK = re.compile(r"((?:周|星期|礼拜)[一二三四五六日天]) *[-–—~～] *((?:(?:周|星期|礼拜))?[一二三四五六日天])")
_MEASURE = (
    r"摄氏度|华氏度|°[CF]|℃|℉|[%％‰°]|秒钟?|分钟|小时|天|周|星期|个月|月|年|日|点|时|岁|"
    r"元|块钱?|次|个|张|只|人|页|件|名|分贝|度|毫[秒米升]|厘米|千米|公里|米|公斤|千克|斤|克|"
    r"升|倍|级|号|章|集|条|字|時間?|分|か月|歳|円|"
    r"(?i:(?:ms|s|min|h|kg|g|km|cm|mm|m|ml|l|gb|mb|[kmg]?hz|hours?|minutes?|seconds?|days?|years?)(?![a-z]))"
)
_RANGE = re.compile(
    rf"{_START}(?P<left>{_SIGN}{_NUMBER})(?P<unit> *(?:{_MEASURE}))?"
    rf" *(?P<sep>{_SEP}) *(?P<right>{_SIGN}{_NUMBER})(?P<other> *(?:{_MEASURE}))?+"
    rf"{_END}(?! *[=＝×÷+−\-]|[％%°℃℉‰])"
)
_OPERATORS = {
    "+": "加",
    "＋": "加",
    "-": "减",
    "−": "减",
    "－": "减",
    "×": "乘以",
    "*": "乘以",
    "÷": "除以",
    "＝": "等于",
    "=": "等于",
    "≥": "大于等于",
    "≤": "小于等于",
    "≠": "不等于",
}
_OPERATOR = rf"[{re.escape(''.join(_OPERATORS))}]"
_EXPRESSION = re.compile(rf"{_START}{_SIGN}{_NUMBER}(?: *{_OPERATOR} *{_SIGN}{_NUMBER})++{_END}")
_TERM = re.compile(rf"^({_SIGN}{_NUMBER})|({_OPERATOR}) *({_SIGN}{_NUMBER})")
_SCALE = r"(?:°[CF]|℃|℉|[%％‰°])"
_SIGNED_TEMPERATURE = re.compile(
    rf"(?P<prefix>(?:^|[，。；：！、？,;!?:]|降至|降到|低至|温度|气温|从|为|是|今天|明天|昨天|今晚|今早|白天|夜里|室外|最低|最高|预计|[~～〜]) *)"
    rf"[-−－–—] *(?={_NUMBER} *(?:{_SCALE}|度))"
)
# Only disambiguate a middle dot as multiplication in an explicit equation.
_DOT_PRODUCT = re.compile(rf"(?<=[0-9]) *· *(?={_SIGN}{_NUMBER} *[＝=])")
_DUPLICATE_SIGN = re.compile(rf"(?P<spoken>零下|(?<!正)负) *[-−－﹣] *(?={_NUMBER}{_END})")
_DUPLICATE_PERCENT = re.compile(rf"(百分之 *{_NUMBER})[%％]|(千分之 *{_NUMBER})‰")
_MINUS_EQUATION = re.compile(rf"(?<=[0-9]) *[—–―] *(?={_SIGN}{_NUMBER} *[＝=])")
_MEASURE_SUM = re.compile(
    rf"{_START}(?P<a>{_SIGN}{_NUMBER}) *(?P<u>{_MEASURE}) *[-−－] *(?P<b>{_SIGN}{_NUMBER}) *(?P=u)"
    rf" *[=＝] *(?P<c>{_SIGN}{_NUMBER}) *(?P=u){_END}"
)
_WITH_UNIT = re.compile(
    rf"{_START}(?P<a>{_SIGN}{_NUMBER}) *(?P<u>{_SCALE}) *(?P<op>{_OPERATOR}) *"
    rf"(?P<b>{_SIGN}{_NUMBER}) *(?P<v>{_SCALE})(?: *[=＝] *(?P<c>{_SIGN}{_NUMBER}) *(?P<w>{_SCALE}))?{_END}"
)
_AMOUNT = re.compile(
    rf"(?<![a-zA-Z0-9_])(?P<currency>人民币|美元|€|\$|￥|¥) *({_SIGN}{_NUMBER})"
    rf"(?: *{_SEP} *(?P=currency)? *({_SIGN}{_NUMBER}))?{_END}(?!,[0-9])"
)
_MONEY = {"美元": "美元", "€": "欧元", "$": "美元", "￥": "元", "¥": "元", "人民币": "元"}
_QUANTITY = re.compile(rf"{_START}(?P<num>{_SIGN}{_NUMBER}) *(?P<unit>{_SCALE}){_END}")
_NEGATIVE = re.compile(rf"{_START}(?<!正负)[−－﹣-]({_NUMBER}){_END}(?!-[0-9])")
_PERCENT = {"%": "百分之", "％": "百分之", "‰": "千分之"}
_UNITS = {"℃": "摄氏度", "°C": "摄氏度", "℉": "华氏度", "°F": "华氏度", "°": "度"}


def _stamp(value: str, lang: str) -> str | None:
    if ":" in value or "：" in value:
        hour, minute, *second = re.split("[:：]", value)
        if int(hour) > 23 or int(minute) > 59 or second and int(second[0]) > 59:
            return None
        if lang == "en":
            return value
        result = str(int(hour)) + ("時" if lang == "ja" else "点")
        for part, unit in zip((minute, *second), ("分", "秒")):
            if part == "00" and not second:
                break
            # Spell the leading zero once. Some providers otherwise say
            # "eight five" rather than "eight oh five".
            prefix = "零" if lang == "zh" and 0 < int(part) < 10 else ""
            result += prefix + str(int(part)) + unit
        return result
    year, month, day = re.split("[-/]", value)
    if value[4] != value[-len(day) - 1]:
        return None
    try:
        date(int(year), int(month), int(day))
    except ValueError:
        return None
    return value if lang == "en" else f"{year}年{int(month)}月{int(day)}日"


def _calendar(m: re.Match, lang: str) -> str:
    prefix = m.string[max(0, m.start() - 12) : m.start()]
    if _NOT_CLOCK.search(prefix):
        return m[0]
    start = _stamp(m["first"], lang)
    if not m["last"]:
        return start or m[0]
    end = _stamp(m["last"], lang)
    return start + _JOIN[lang] + end if start and end else m[0]


def _sign(value: str) -> tuple[str, str]:
    if value[0] in "-−－﹣":
        return "负", value[1:]
    if value[0] in "+＋":
        return "正", value[1:]
    return "", value


def _quantity(value: str, unit: str) -> str:
    sign, digits = _sign(value)
    if unit.strip() in _PERCENT:
        return sign + _PERCENT[unit.strip()] + digits
    return sign + digits + _UNITS.get(unit.strip(), unit)


def _subtraction(m: re.Match) -> str:
    a, b, c = (_quantity(m[key], m["u"]) for key in ("a", "b", "c"))
    return f"{a}减{b}等于{c}"


def _equation(m: re.Match) -> str:
    if not m["c"] and m["op"] in "-－":
        return m[0]
    result = _quantity(m["a"], m["u"]) + _OPERATORS[m["op"]] + _quantity(m["b"], m["v"])
    return result if not m["c"] else result + "等于" + _quantity(m["c"], m["w"])


def _money(m: re.Match) -> str:
    suffix = m.string[m.end() : m.end() + 3].lstrip()
    if suffix.startswith(("元", "刀", "美元", "日元", "欧元", "人民币", "万", "亿")):
        return m[0]
    sign, digits = _sign(m[2])
    amount = sign + digits
    if m[3]:
        amount += "到" + "".join(_sign(m[3]))
    return amount + _MONEY[m[1]]


def _range(m: re.Match, lang: str, *, compact: bool = False) -> str:
    left, right = m["left"], m["right"]
    a, b = m["unit"] or "", m["other"] or ""
    if m["sep"] in ("-", "－"):
        # "5元 - 3元" in a calculation and "3元 - 5元" in a price
        # range share a separator. Require an arithmetic cue without "=".
        if a and a.strip() == b.strip() and lang == "zh" and not compact:
            prefix = m.string[max(0, m.start() - 10) : m.start()].rstrip(" ：:")
            if prefix.endswith(("计算", "算算", "算一下", "算式", "结果是", "减法")):
                return _quantity(left, a) + "减" + _quantity(right, b)
        if not (a or b) or left.startswith("0") and len(left) > 1 and left[1] != ".":
            return m[0]
        if not a and right.startswith("-") and left[0].isdigit() and "--" in m[0]:
            if b.strip() in {"℃", "℉", "°C", "°F", "度", "摄氏度", "华氏度"}:
                return m[0]
            right = right[1:]
        if not a and left.isdigit() and right.isdigit() and int(left) > int(right):
            return m[0]
    if lang == "zh" and not compact:
        if not a and b.strip() in _PERCENT and not m.string.endswith(("百分之", "千分之"), 0, m.start()):
            a = b
        return _quantity(left, a) + _JOIN[lang] + _quantity(right, b)
    return left + a + _JOIN[lang] + right + b


def _math(m: re.Match) -> str:
    # Compact ASCII pairs may be scores or parts of a phone number.
    if not any(c in m[0] for c in " =＝−×÷≤≥≠"):
        return m[0]
    return "".join(
        "".join(_sign(first)) if first else _OPERATORS[op] + "".join(_sign(number))
        for first, op, number in _TERM.findall(m[0])
    )


def read_numbers(text: str, language: str, *, compact: bool = False) -> str:
    if language == "zh":
        text = _WEEK.sub(r"\1到\2", text)
        text = _DUPLICATE_SIGN.sub(r"\g<spoken>", text)
        text = _DUPLICATE_PERCENT.sub(r"\1\2", text)
    if not any(c.isdecimal() for c in text):
        return text
    if compact:
        return _RANGE.sub(lambda m: _range(m, language, compact=True), text)
    text = _DATED_RANGE.sub(lambda m: m[1] + _JOIN[language] + m[2], text)
    text = _CALENDAR.sub(lambda m: _calendar(m, language), text)
    if language == "zh":
        text = _SIGNED_TEMPERATURE.sub(lambda m: m["prefix"] + "-", text)
        text = _DOT_PRODUCT.sub("×", text)
        text = _MINUS_EQUATION.sub("−", text)
        text = _MEASURE_SUM.sub(_subtraction, text)
        text = _WITH_UNIT.sub(_equation, text)
        text = _AMOUNT.sub(_money, text)
    text = _RANGE.sub(lambda m: _range(m, language), text)
    if language == "zh":
        text = _EXPRESSION.sub(_math, text)
        text = _QUANTITY.sub(lambda m: _quantity(m["num"], m["unit"]), text)
        text = _NEGATIVE.sub(lambda m: "负" + m[1], text)
    return text
