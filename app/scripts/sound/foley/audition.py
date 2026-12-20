"""Prepare time-aligned comparison clips and listening notes from the two sound banks."""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np
import soundfile as sf
from foley import PALETTES, RATE, TAP, gain, loudness, n, peak
from scipy import signal

# Use real baseline cues for the eleven shared gestures. For the additional
# five, reflect mouse interactions in the previous client, including silence.
SCORE = [
    (0.20, "boot"),
    (1.33, "tap"),
    (1.53, "tap"),
    (1.78, "tap"),
    (2.05, "tap"),
    (2.56, "confirm"),
    (3.31, "on"),
    (3.91, "off"),
    (4.6, "cancel"),
    (5.55, "phone-in"),
    (6.5, "tap"),
    (7.14, "phone-out"),
    (8.1, "notify"),
    (9.14, "complete"),
    (10.62, "send"),
    (11.56, "memory-save"),
    (12.97, "memory-recall"),
    (14.21, "clock"),
    (15.69, "heart"),
    (17.06, "home"),
]
LEGACY = {"clock": None, "heart": None, "memory-recall": None, "memory-save": "tap", "send": "tap"}
DEMO_LENGTH = 18.0
SHARED_LENGTH = 10.45
# Fixed reference across auditions. Always leave 8.3 dB of peak headroom.
REFERENCE_LUFS = -27.812
PREVIEW_LENGTH = 5.275
PREVIEW = [
    (0.08, "tap"),
    (0.31, "tap"),
    (0.58, "on"),
    (1.03, "confirm"),
    (1.55, "phone-in"),
    (2.24, "send"),
    (2.74, "memory-save"),
    (3.37, "memory-recall"),
    (4.21, "complete"),
]


def read(folder, bank, key):
    if bank == "old":
        key = LEGACY.get(key, key)
        if not key:
            return np.zeros((1, 2))
        bank = "warm"
    y, sr = sf.read(folder / f"{bank}-{key}.wav", always_2d=True)
    if sr != RATE:
        y = signal.resample_poly(y, RATE, sr, axis=0)
    if y.shape[1] == 1:
        y = np.repeat(y / math.sqrt(2), 2, axis=1)
    return y


def montage(folder, bank, score=SCORE, seconds=DEMO_LENGTH):
    y = np.zeros((n(seconds), 2))
    count = 0
    for start, key in score:
        if key == "tap" and bank != "old":
            key = TAP[count % len(TAP)]
            count += 1
        x = read(folder, bank, key)
        y[n(start) : n(start) + len(x)] += x
    return y


def previews(current, output):
    # Keep the two filenames and duration of the in-repo listening page.
    output.mkdir(parents=True, exist_ok=True)
    for name in PALETTES:
        path = output / f"{name}-preview.wav"
        y = montage(current, name, PREVIEW, PREVIEW_LENGTH)
        sf.write(path, y, RATE, "PCM_16")
        if sf.info(path).frames != n(PREVIEW_LENGTH):
            raise ValueError(f"Truncated preview: {path}")


def audition(current, original, output):
    output.mkdir(parents=True, exist_ok=True)
    scenes = {name: montage(current, name) for name in PALETTES}
    scenes["old"] = montage(original, "old")
    # Match the common section independently of the new Easter eggs.
    ref = {name: loudness(y[: n(SHARED_LENGTH)]) for name, y in scenes.items()}
    target = min([REFERENCE_LUFS] + [ref[k] - 8.3 - 20 * math.log10(peak(y)) for k, y in scenes.items()])
    metadata = {"timeline": SCORE, "legacySubstitutions": LEGACY, "clips": {}}
    for name, y in scenes.items():
        offset = target - ref[name]
        y *= gain(offset)
        sf.write(output / f"{name}.wav", y, RATE, "PCM_16")
        metadata["clips"][name] = {
            "adjustmentDB": round(offset, 3),
            "matchedSectionLUFS": round(loudness(y[: n(SHARED_LENGTH)]), 3),
            "fullLUFS": round(loudness(y), 3),
            "truePeak": round(20 * math.log10(peak(y)), 3),
        }
    (output / "timeline.json").write_text(json.dumps(metadata, indent=2) + "\n")
    print(json.dumps(metadata["clips"], indent=2))


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("current", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--baseline", type=Path, help="Also compare against a previous warm bank")
    args = cli.parse_args()
    previews(args.current, args.output / "previews")
    if args.baseline:
        audition(args.current, args.baseline, args.output / "demo")
