"""Check the WAV library, manifest, listening clips and repeated interactions offline."""

from __future__ import annotations

import argparse
import json
import math
from hashlib import sha256
from pathlib import Path

import numpy as np
import soundfile as sf
from audition import DEMO_LENGTH, PREVIEW, PREVIEW_LENGTH, SHARED_LENGTH, montage
from foley import CUES, PALETTES, RATE, TAP, Scene, loudness, n, peak, pitch


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def read(path, seconds):
    info = sf.info(path)
    require(
        (info.format, info.channels, info.subtype, info.samplerate, info.frames)
        == ("WAV", 2, "PCM_16", RATE, n(seconds)),
        f"{path}: invalid WAV format or duration",
    )
    data, _ = sf.read(path, dtype="int16")
    return data


def peak_db(y):
    return 20 * math.log10(peak(y))


def analyze(cue, pcm, entry):
    y = pcm.astype(float) / 32768
    require(not np.any(pcm[[0, -1]]), f"{cue}: nonzero edge")
    start = np.flatnonzero(np.abs(y).max(axis=1) > 0.001)
    require(start.size and start[0] < n(0.020), f"{cue}: slow or missing attack")
    mono_db = 10 * math.log10(np.mean(np.mean(y, axis=1) ** 2) / np.mean(y * y))
    require(mono_db > -0.5, f"{cue}: phase cancellation on mono devices")
    power = np.mean(np.abs(np.fft.rfft(y, axis=0)) ** 2, axis=1)
    frequencies = np.fft.rfftfreq(len(y), 1 / RATE)
    high_db = 10 * math.log10(power[frequencies > 5000].sum() / power.sum())
    require(high_db < -14, f"{cue}: too much high-frequency energy")
    lufs = loudness(y)
    dbtp = peak_db(y)
    require(abs(lufs - CUES[cue].loudness) < 0.25, f"{cue}: missed target level")
    require(dbtp <= -8, f"{cue}: excessive intersample peak")
    for key, value in {
        "lufs": lufs,
        "truePeak": dbtp,
        "peak": np.abs(y).max(),
        "rms": np.mean(y * y) ** 0.5,
    }.items():
        tolerance = 0.001 if key in ("lufs", "truePeak") else 1e-5
        require(abs(entry[key] - value) <= tolerance, f"{cue}: incorrect {key} in manifest")
    return {
        "lufs": round(lufs, 3),
        "peakDBTP": round(dbtp, 3),
        "onsetMs": round(1000 * start[0] / RATE, 3),
        "monoDeltaDB": round(mono_db, 3),
        "above5kDB": round(high_db, 2),
        "energyCentroidHz": round(float(power @ frequencies / power.sum()), 1),
    }


def check_theme(waves):
    # Read each fundamental after the attack to leave out the pencil strokes.
    def note(cue, start, end, midi):
        mono = waves[cue][n(start) : n(end)].mean(axis=1)
        frequency = int(np.abs(np.fft.rfft(mono * np.hanning(len(mono)), RATE)).argmax())
        require(abs(frequency - pitch(midi)) < 5, f"{cue}: expected MIDI {midi}, got {frequency} Hz")
        return frequency

    # The completion cue joins both halves of the theme. Boot plays it an octave lower.
    windows = ((0.026, 0.102), (0.131, 0.224), (0.275, 0.33), (0.355, 0.501))
    melody = (74, 69, 76, 78)
    for (start, end), midi in zip(windows, melody, strict=True):
        note("complete", start, end, midi)
        note("boot", start, end, midi - 12)

    memory = (
        ("memory-save", 0.148, 0.199),
        ("memory-save", 0.24, 0.315),
        ("memory-recall", 0.020, 0.08),
        ("memory-recall", 0.121, 0.235),
    )
    return [note(*window, midi) for window, midi in zip(memory, melody, strict=True)]


def stress(folder, palette):
    # Use dry assets, before the runtime's bus gain and peak protection.
    cases = {
        "tap100": [(i * 0.065, "tap") for i in range(100)],
        "switch48": [(i * 0.09, "on" if i % 2 else "off") for i in range(48)],
        "fourVoices": [(0, cue) for cue in ("boot", "notify", "clock", "heart")],
    }
    result = {}
    for name, score in cases.items():
        mix = montage(folder, palette, score, score[-1][0] + 1)
        db = peak_db(mix)
        require(db < -1, f"{palette}/{name}: insufficient headroom")
        result[name] = {"peakDBTP": round(db, 2), "lufs": round(loudness(mix), 2)}
    return result


def check_demos(folder):
    result = {}
    for name in (*PALETTES, "old"):
        y = read(folder / f"{name}.wav", DEMO_LENGTH) / 32768
        require(peak_db(y) <= -8, f"{name}: audition peak too high")
        result[name] = {
            "sharedLUFS": round(loudness(y[: n(SHARED_LENGTH)]), 3),
            "fullLUFS": round(loudness(y), 3),
        }
    levels = [m["sharedLUFS"] for m in result.values()]
    require(max(levels) - min(levels) <= 0.1, "Audition levels do not match")
    return result


def verify(folder, exact):
    data = json.loads((folder / "manifest.json").read_text())
    public = "sfx" in data
    entries = data["sfx"] if public else data
    assets = folder if public else folder / "production"
    previews = folder if public else folder / "previews"
    expected = {f"{p}/{c}" for p in PALETTES for c in CUES}
    require(set(entries) == expected, "Manifest cue IDs do not match the library")
    metrics = {}
    result = {"clips": metrics, "palettes": {}}
    hashes = set()
    for palette in PALETTES:
        waves = {}
        for cue, spec in CUES.items():
            name = f"{palette}/{cue}"
            entry = entries[name]
            path = assets / f"{palette}-{cue}.wav"
            require(
                (entry["file"], entry["sampleRate"], entry["frames"]) == (path.name, RATE, n(spec.seconds)),
                f"{name}: incorrect file metadata",
            )
            pcm = read(path, spec.seconds)
            if exact:
                require(np.array_equal(pcm, Scene(palette, cue).render()), f"{path}: render mismatch")
            waves[cue] = pcm
            hashes.add(sha256(pcm.tobytes()).digest())
            metrics[name] = analyze(cue, pcm, entry)
            if cue in TAP or cue == "send":
                require(metrics[name]["onsetMs"] < 3, f"{name}: delayed feedback")
        taps = np.stack([waves[cue].ravel() for cue in TAP])
        corr = np.max(np.abs(np.corrcoef(taps) - np.eye(len(taps))))
        require(corr < 0.75, f"{palette}: tap takes sound too similar")
        preview = read(previews / f"{palette}-preview.wav", PREVIEW_LENGTH) / 32768
        expected_preview = montage(assets, palette, PREVIEW, PREVIEW_LENGTH)
        require(np.max(np.abs(preview - expected_preview)) <= 1 / 32768, f"{palette}: stale preview")
        require(peak_db(preview) <= -8, f"{palette}: preview peak too high")
        result["palettes"][palette] = {
            "memoryHz": check_theme(waves),
            "maxTapCorrelation": round(float(corr), 3),
            "previewLUFS": round(loudness(preview), 3),
            "stress": stress(assets, palette),
        }
    require(len(hashes) == len(expected), "Duplicate audio")
    preview_levels = [entry["previewLUFS"] for entry in result["palettes"].values()]
    require(max(preview_levels) - min(preview_levels) < 0.25, "Preview levels do not match")
    warm, glass = [np.mean([metrics[f"{p}/{k}"]["energyCentroidHz"] for k in TAP]) for p in PALETTES]
    require(glass > warm * 1.4, "Insufficient material contrast")
    if (folder / "demo").is_dir():
        result["demos"] = check_demos(folder / "demo")
    return result


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("folder", type=Path)
    cli.add_argument("--exact", action="store_true", help="Re-render and compare PCM on the production host")
    args = cli.parse_args()
    print(json.dumps(verify(args.folder, args.exact), indent=2))
