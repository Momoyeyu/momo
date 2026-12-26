"""Shared local lexicon for speech rechecks and candidate spelling."""

# Only spelling variants. A model cannot invent text, actions or permissions.
TERMS = {
    "momo": (
        "mo mo",
        "momo",
        "モモ",
        "もも",
        "陌木",
        "mo某",
        "陌陌",
        "默默",
        "陌默",
        "默陌",
        "摸摸",
        "茉茉",
        "莫莫",
    ),
    "Minecraft": (
        "mine craft",
        "minecraft",
        "mininecraft",
        "マインクラフト",
        "マイクラフト",
        "マイグラフト",
        "麦块",
        "麦克拉夫特",
    ),
    "QQ": ("q q", "qq", "キューキュー"),
    "Skydive": ("sky dive", "skydive", "スカイダイブ"),
    "BGM": ("b g m", "bgm", "ビー ジー エム"),
    "TTS": ("t t s", "tts", "ティーティーエス"),
    "MCP": ("m c p", "mcp", "エムシーピー"),
    "Python": ("python", "派森", "拍森", "パイソン"),
    "GitHub": ("git hub", "github", "ギットハブ"),
    "VS Code": ("vs code", "vscode", "v s code"),
    "Live2D": ("live 2d", "live2d", "live two d"),
    "Fabric": ("fabric",),
    "红石": ("红十", "洪石"),
    "末影龙": ("末影隆", "莫影龙", "末映龙"),
    "下界": ("夏界", "下届"),
    "工作台": ("工作抬",),
    "クラフト": ("くらふと",),
}
SPELLINGS = {alias.casefold(): word for word, aliases in TERMS.items() for alias in aliases}
# One repeated letter inside a known word is a candidate, never a global
# replacement. Keep the short words and user identifiers out of this rule.
for _term in TERMS:
    if _term.isascii() and _term.isalpha() and len(_term) >= 5:
        for _pos in range(1, len(_term)):
            SPELLINGS.setdefault((_term[:_pos] + _term[_pos - 1 :]).casefold(), _term)


def term_spelling(token: str) -> str | None:
    return next((word for word in TERMS if token.casefold() == word.casefold()), None)
