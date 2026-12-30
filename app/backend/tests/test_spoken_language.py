"""Recognition evidence comes exclusively from the passed PCM."""

from types import SimpleNamespace

import numpy as np
import pytest

from app.services import spoken_language as spoken

RATE = 16000
JA = "<|ja|>"
ZH = "<|zh|>"


def split(monkeypatch, original, lang, reads):
    monkeypatch.setattr(spoken, "_pause", lambda *_args: RATE)
    decoded = iter(reads)

    def listen(audio):
        assert RATE < audio.size < RATE * 2
        text, language = next(decoded)
        return SimpleNamespace(text=text, lang=language)

    raw = SimpleNamespace(text=original, lang=lang, tokens=[original], timestamps=[0.1])
    return spoken.multilingual(raw, np.zeros(RATE * 2, dtype=np.float32), RATE, listen)


def test_local_second_listen_repairs_a_lost_japanese_clause(monkeypatch):
    heard = [("この花。", JA), ("是不是很好看？", ZH)]
    assert split(monkeypatch, "是不是很好看？", ZH, heard) == "この花，是不是很好看？"


@pytest.mark.parametrize("second", ["先别走。", "先别动。"])
def test_missing_negative_only_recovered_with_consensus(monkeypatch, second):
    original = "ちょっと待って新ビデ。"
    heard = [("ちょっと待って。", JA), ("先别动。", ZH), (second, ZH)]
    expected = "ちょっと待って，先别动。" if second == "先别动。" else original
    assert split(monkeypatch, original, JA, heard) == expected


@pytest.mark.parametrize(
    ("original", "first", "last"),
    [
        ("おはよう你别走。", "おはよう。", "你快走。"),
        ("おはよう屋里亮。", "おはよう。", "确认支付。"),
        ("おはよう拿三个。", "おはよう。", "拿两个。"),
        ("おはよう啊很好。", "おはよう。", "都很好。"),
        ("おはよう我没说。", "おはよう。", "同意了。"),
        ("おはよう走吧。", "おはよう。", "打开麦克风。"),
        ("おはよう走吧。", "おはよう。", "按下删除。"),
        ("おはよう走吧。", "おはよう。", "现在退出。"),
        ("おはよう走吧。", "おはよう。", "是的走吧。"),
        ("阿蓝すごいね。打得漂亮。", "もうもうすごいね。", "打得漂亮。"),
    ],
)
def test_no_permissions_number_swaps_or_dropped_fillers(monkeypatch, original, first, last):
    assert split(monkeypatch, original, ZH, [(first, JA), (last, ZH)]) == original


def test_clipped_term_needs_complete_matching_context(monkeypatch):
    raw = "这个gi我没有用过。"
    heard = [("这个GitHub。", ZH), ("我没有用过。", ZH)]
    assert split(monkeypatch, raw, ZH, heard) == "这个GitHub我没有用过。"
    assert split(monkeypatch, raw, ZH, [("这个gitlab。", ZH), heard[1]]) == raw
    assert split(monkeypatch, raw, ZH, [heard[0], ("我也没用过。", ZH)]) == raw


def test_digits_and_quotes_never_enter_split_decode(monkeypatch):
    for phrase in ("ゲーム12ラウンド", "第2次お茶会。", "「最初の一歩」你说呢？", "保存到abc.txt"):
        assert split(monkeypatch, phrase, JA, []) == phrase


def test_suspicious_suffix_cannot_gain_permission_or_commands():
    raw = "ゲーム2シャンいーワ？"
    result = SimpleNamespace(
        text=raw, tokens=list(raw), timestamps=[0.5 + i * 0.18 for i in range(len(raw))]
    )
    samples = np.zeros(RATE * 3, dtype=np.float32)
    for hypothesis in ("你可以授权。", "你确认支付。", "你打开网页。", "不要说话。", "你拿三件。"):

        def listen(_, heard=hypothesis):
            return SimpleNamespace(text=heard)

        assert spoken.mixed_tail(result, samples, RATE, listen) == raw


def test_short_interjection_keeps_quiet_syllables_and_edges():
    samples = np.zeros(RATE, dtype=np.float32)
    samples[4000:8500] = 0.09
    cropped = spoken.short_speech(samples, RATE)
    assert np.count_nonzero(cropped) == 4500 and cropped.size >= 4499 + 2 * 1280
    samples[:20] = 0.005
    assert spoken.short_speech(samples, RATE) is samples
    assert spoken.short_speech(samples[:5], RATE).size == 5


def test_real_pause_search_ignores_clip_edges_and_silence():
    x = np.full(2 * RATE, 0.05, dtype=np.float32)
    x[:4000] = x[-4000:] = 0
    x[15200:16800] = 0
    heard = SimpleNamespace(tokens=["你好", "，", "元気"], timestamps=[0.35, 0.72, 1.2])
    assert spoken._pause(heard, x, RATE) == RATE
    assert spoken._pause(heard, np.zeros_like(x), RATE) is None


@pytest.mark.parametrize("peak", [0.025, 0.12, 0.76])
@pytest.mark.parametrize("offset", [0, 83, 161, 338])
def test_quiet_short_word_keeps_the_same_context_across_vad_alignments(peak, offset):
    word = peak * np.sin(2*np.pi*228*np.arange(3520)/RATE)
    # In a duplex stream a 220 ms interjection can include >1 s of quiet context.
    signal = np.pad(word.astype("f"), (9800+offset, 8400-offset))
    result = spoken.short_speech(signal, RATE)
    assert .36 < len(result)/RATE < .40
    assert np.abs(result[:1100]).max() == np.abs(result[-1100:]).max() == 0
    assert np.count_nonzero(result) == np.count_nonzero(word)


@pytest.mark.parametrize("prefix", [0.025, .003, .001, .0007])
def test_never_trims_a_faint_negative_prefix(prefix):
    samples = np.zeros(22528, dtype="f")
    samples[2900:4300] = prefix * np.sin(2*np.pi*110*np.arange(1400)/RATE)
    samples[13800:17200] = 0.38
    assert spoken.short_speech(samples, RATE) is samples


@pytest.mark.parametrize("duration", [1.0, 1.5, 1.7])
def test_a_long_vowel_and_continuous_noise_do_not_qualify_as_isolated_syllables(duration):
    samples = np.zeros(int(RATE*duration), dtype="f")
    samples[2100:-2000] = .13
    assert spoken.short_speech(samples, RATE) is samples
    samples[2100:-2000] = .001
    assert spoken.short_speech(samples, RATE) is samples
