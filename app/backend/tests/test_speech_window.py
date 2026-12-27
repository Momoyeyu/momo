from types import SimpleNamespace

import numpy as np

from app.services.speech_window import SpeechWindow
from app.services.spoken_language import mixed_tail


def seg(start, values):
    return SimpleNamespace(start=start, samples=np.asarray(values, dtype=np.float32))


def test_overlapping_segments_do_not_repeat_samples(monkeypatch):
    monkeypatch.setattr(SpeechWindow, "LEAD", 4)
    monkeypatch.setattr(SpeechWindow, "TAIL", 2)
    window = SpeechWindow(16)
    window.push(np.arange(16, dtype=np.float32))
    window.push(np.arange(16, 20, dtype=np.float32))

    np.testing.assert_array_equal(window.take(seg(6, [6, 7])), np.arange(4, 10))
    np.testing.assert_array_equal(window.take(seg(8, [8, 9])), np.array([10, 11]))


def test_ring_wrap_preserves_sample_order(monkeypatch):
    monkeypatch.setattr(SpeechWindow, "LEAD", 4)
    monkeypatch.setattr(SpeechWindow, "TAIL", 2)
    window = SpeechWindow(8)
    window.push(np.arange(6, dtype=np.float32))
    window.push(np.array([6, 7, 8, 9], dtype=np.float32))

    np.testing.assert_array_equal(window.take(seg(6, [6])), np.arange(2, 9))


def test_short_pauses_in_a_longer_command_prepare_the_whole_confirmed_phrase(monkeypatch):
    monkeypatch.setattr(SpeechWindow, "LEAD", 4)
    monkeypatch.setattr(SpeechWindow, "TAIL", 2)
    samples = np.arange(1, 129, dtype=np.float32)
    ring = SpeechWindow(160, microphone=True)
    ring.push(samples)
    # The early endpoint mistakes both short pauses for the end of the
    # instruction. The final endpoint hears "wait ... don't ... click".
    for start in (4, 34):
        ring.take(seg(start, samples[start:start + 20]), preview=True)
    preview = ring.take(seg(67, samples[67:87]), preview=True)
    final = ring.take(seg(4, samples[4:87]))
    np.testing.assert_array_equal(final, samples[:89])
    np.testing.assert_array_equal(preview, final)
    np.testing.assert_array_equal(ring.take(seg(96, samples[96:116]), preview=True), samples[92:118])


def test_a_prior_syllable_never_validates_a_silent_preview_or_another_session(monkeypatch):
    monkeypatch.setattr(SpeechWindow, "LEAD", 4)
    monkeypatch.setattr(SpeechWindow, "TAIL", 2)
    ring = SpeechWindow(96, microphone=True)
    samples = np.r_[np.ones(30), np.zeros(32)].astype(np.float32)
    ring.push(samples)
    ring.take(seg(4, samples[4:28]), preview=True)
    assert not ring.take(seg(34, samples[34:55]), preview=True).size
    ring.finish()
    ring.push(np.ones(32, dtype=np.float32))
    assert ring.take(seg(71, np.ones(18)), preview=True).size == 24


def test_finish_excludes_old_audio_from_later_segments(monkeypatch):
    monkeypatch.setattr(SpeechWindow, "LEAD", 4)
    monkeypatch.setattr(SpeechWindow, "TAIL", 2)
    window = SpeechWindow(16)
    window.push(np.arange(12, dtype=np.float32))
    window.finish()

    assert window.take(seg(8, [8, 9])).size == 0
    window.push(np.arange(12, 18, dtype=np.float32))
    np.testing.assert_array_equal(window.take(seg(12, [12, 13])), np.arange(12, 16))


def test_first_word_after_pause_keeps_lead_without_replaying_pause(monkeypatch):
    monkeypatch.setattr(SpeechWindow, "LEAD", 4)
    monkeypatch.setattr(SpeechWindow, "TAIL", 2)
    window = SpeechWindow(32)
    window.push(np.arange(20, dtype=np.float32))
    window.take(seg(2, [2]))
    window.push(np.arange(20, 52, dtype=np.float32))

    np.testing.assert_array_equal(window.take(seg(40, [40, 41])), np.arange(36, 44))


def test_short_foreign_suffix_requires_timing_and_a_second_acoustic_read():
    samples = np.zeros(48000, dtype=np.float32)
    raw = "ゲーム2シャンいーワ？"
    result = SimpleNamespace(
        text=raw, tokens=list(raw), timestamps=[0.5 + i * 0.18 for i in range(len(raw))]
    )
    replayed = []

    def listen(suffix):
        replayed.append(suffix.size)
        return SimpleNamespace(text="你想一起玩吗？")

    assert mixed_tail(result, samples, 16000, listen) == "ゲーム你想一起玩吗？"
    assert len(replayed) == 1 and replayed[0] < samples.size
    for unchanged in (
        "ゲーム8。",
        "ゲーム8シャンいーワ？",
        "「ゲーム2シャンいーワ？」",
        "ゲーム2しないで",
        "ゲームに来たよ",
    ):
        result = SimpleNamespace(text=unchanged)
        assert mixed_tail(result, samples, 16000, listen) == unchanged
    assert len(replayed) == 1


def test_mixed_tail_second_decode_runtime_error_keeps_original():
    raw = "ゲーム2シャンいーワ？"
    result = SimpleNamespace(
        text=raw, tokens=list(raw), timestamps=[0.5 + i * 0.18 for i in range(len(raw))]
    )
    calls = []

    def decode(audio):
        calls.append(audio.size)
        raise RuntimeError("second decode failed")

    assert mixed_tail(result, np.zeros(48000, dtype=np.float32), 16000, decode) == raw
    assert len(calls) == 1


def test_previewing_a_segment_does_not_claim_the_next_sentence_or_trim_its_start(monkeypatch):
    monkeypatch.setattr(SpeechWindow, "LEAD", 3)
    monkeypatch.setattr(SpeechWindow, "TAIL", 1)
    window = SpeechWindow(16)
    window.push(np.arange(12, dtype=np.float32))
    first = window.take(seg(4, [4, 5]), preview=True)
    np.testing.assert_array_equal(first, np.arange(1, 7))
    complete = window.take(seg(4, [4, 5, 6, 7]))
    np.testing.assert_array_equal(complete, np.arange(1, 9))
    np.testing.assert_array_equal(window.take(seg(10, [10]), preview=True), np.arange(9, 12))


def test_mic_rejects_quantization_noise_before_adding_lead_or_consuming_audio():
    window = SpeechWindow(4096, microphone=True)
    bit = 1 / 32768
    quiet = np.full(512, 3 * bit, dtype=np.float32)
    residue = np.full(512, bit, dtype=np.float32)
    window.push(quiet)
    window.push(residue)
    # The leading margin contains real audio, but the proposed segment does not.
    for preview in (True, False):
        assert not window.take(seg(512, residue), preview=preview).size
    window.push(quiet)
    np.testing.assert_array_equal(window.take(seg(1024, quiet)), np.concatenate([quiet, residue, quiet]))
    assert not window.confirms_onset()


def test_mic_verifies_only_recent_unclaimed_samples_across_ring_wrap():
    window = SpeechWindow(2304, microphone=True)
    bit = 1 / 32768
    window.push(np.full(512, bit * 3))
    window.push(np.zeros(2048))
    assert not window.confirms_onset()
    samples = np.zeros(512)
    samples[:15] = -2 * bit
    window.push(samples)
    assert not window.confirms_onset()
    window.push(np.array([2 * bit]))
    assert window.confirms_onset()
    window.finish()
    assert not window.confirms_onset()


def test_recording_keeps_original_samples_even_at_one_bit():
    window = SpeechWindow(16)
    source = np.full(16, 1 / 32768, dtype=np.float32)
    window.push(source)
    assert window.confirms_onset()
    np.testing.assert_array_equal(window.take(seg(0, source)), source)
