"""Small offline sampler and synths for Phase & Presence. No player dependency."""

from __future__ import annotations

import re
from collections import defaultdict
from functools import lru_cache
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr
from scipy import signal

SR = 48000
PI2 = 2 * np.pi
KEYS = "C C# D D# E F F# G G# A A# B".split()


def midi(note: str) -> int:
    return 12 * (int(note[-1]) + 1) + KEYS.index(note[:-1])


def hz(key: float) -> float:
    return 440 * 2 ** ((key - 69) / 12)


def filter_audio(y, cutoff, kind="lowpass", order=2):
    sos = signal.butter(order, cutoff, kind, fs=SR, output="sos")
    return signal.sosfilt(sos, y, axis=0).astype(np.float32)


def envelope(t, attack, hold, release):
    start = 0.5 - 0.5 * np.cos(np.pi * np.minimum(t / attack, 1))
    exit_time = np.clip((t - hold) / release, 0, 1)
    return start * (1 - exit_time) ** 2 * (1 - exit_time**2)


def stereo(y, pan, width):
    mid = (y[:, :1] + y[:, 1:]) * 0.5
    gain = np.sqrt([1 - pan, 1 + pan]).astype(np.float32)
    return (mid + (y - mid) * width) * gain


def tune(y, sr, key):
    """Resolve fundamentals and pitch errors without straightening vibrato."""
    base = hz(key)
    window = y[int(0.065 * sr) : int(0.84 * sr)].mean(axis=1)
    n = 2**18
    amp = np.abs(np.fft.rfft(window * np.hanning(len(window)), n))
    f = np.arange(-120, 121) / 100
    candidate = base * 2 ** (f / 12) * (n / sr)
    evidence = sum(amp[np.rint(candidate * harmonic).astype(int)] / harmonic for harmonic in range(1, 5))
    return f[evidence.argmax()] if max(evidence) > amp.max() * 0.07 else 0


def level(y, window=0.095):
    # Match a short sustained sound, leaving the attack intact.
    n = int(SR * window)
    p = y[: len(y) // n * n].reshape(-1, 2 * n)
    return max(np.sqrt(np.max(np.mean(p**2, axis=1))), np.max(np.abs(y)) / 7.5, 1e-7)


BOWED = {"strings", "cello"}
WINDS = {"clarinet", "flute", "harmonica"}
DRUMS = {"cajon", "shaker"}
# Attack, release in seconds and width at the microphone pair.
SHAPING = {
    "piano": (0.002, 0.39, 0.71),
    "upright": (0.002, 0.26, 0.56),
    "harp": (0.002, 0.44, 0.67),
    "concert": (0.003, 0.62, 0.57),
    "marimba": (0.001, 0.23, 0.63),
    "vibes": (0.002, 0.56, 0.73),
    "glock": (0.001, 0.48, 0.61),
    "plucked": (0.002, 0.14, 0.64),
    "viola": (0.002, 0.13, 0.67),
    "bass": (0.004, 0.15, 0.29),
    "cajon": (0.001, 0.17, 0.58),
    "shaker": (0.001, 0.06, 0.73),
    "strings": (0.19, 0.72, 0.94),
    "cello": (0.12, 0.66, 0.76),
    "clarinet": (0.044, 0.21, 0.71),
    "flute": (0.065, 0.32, 0.73),
    "harmonica": (0.043, 0.205, 0.64),
    "folk": (0.007, 0.247, 0.42),
    "tine": (0.002, 0.29, 0.68),
    "ribbon": (0.28, 0.83, 0.9),
    "spark": (0.004, 0.35, 0.54),
    "pulse": (0.008, 0.11, 0.32),
}


class Bank:
    def __init__(self, directory: Path):
        self.roots = defaultdict(dict)
        for path in sorted(directory.glob("*/*.wav")):
            match = re.search(r"_([A-G]#?)(-?\d+)[_.]", path.name)
            if not match:
                continue
            name = path.parent.name
            key = midi(match[1] + match[2]) + (0 if name == "concert" else 12)
            # Soft high marimba recordings are dominated by rumble.
            if name == "marimba" and key > 85 and "_soft" in path.name:
                continue
            self.roots[name].setdefault(key, []).append(path)
        self.directory = directory

    def choose(self, instrument: str, key: int, touch: float, rr: int):
        if instrument == "shaker":
            motion = "Down" if key % 2 == 0 else "Up"
            size = "High" if key >= 46 else "Low"
            return self.directory / f"shaker/Mid_Shaker{size}Faster_{motion}_rr{1 + rr % 2}.wav", 0
        if instrument == "cajon":
            hit = {36: "hit2_mp", 38: "hit1_mp", 37: "hit3_mp"}.get(key, "hit2_pp")
            return self.directory / f"cajon/Cajon_{hit}_rr{1 + rr % 2}.wav", 0
        roots = self.roots[instrument]
        root = min(roots, key=lambda x: abs(x - key))
        paths = roots[root]
        if len(paths) > 1 and re.search("_rr2", paths[-1].stem, re.I):
            paths = paths[rr % 2 :: 2]
        if instrument == "marimba":
            paths = list(reversed(paths))
        # The quietest Kawai notes have 30 dB less headroom over room noise.
        if instrument == "piano" and "_v1_" in paths[0].name:
            paths = paths[1:]
        return paths[int(touch >= 0.64 and len(paths) > 1)], root

    @lru_cache(maxsize=185)
    def read(self, path: Path, root: int):
        with sf.SoundFile(path) as f:
            sr = f.samplerate
            y = f.read(sr * 8, dtype="float32", always_2d=True)
        if y.shape[1] == 1:
            y = np.repeat(y, 2, axis=1)
        elif y.shape[1] != 2:
            raise ValueError(f"Expected a mono or stereo sample: {path.name}")
        tuning = tune(y, sr, root) if root else 0.0
        # Find a common onset without cutting off the key, bow or breath.
        block = int(sr * 0.003)
        rms = np.sqrt(np.mean(y[: len(y) // block * block].reshape(-1, block * 2) ** 2, axis=1))
        start = max(0, (np.argmax(rms > rms.max() * 0.07) - 2) * block)
        return y[start:].copy(), sr, tuning

    @lru_cache(maxsize=255)
    def pitch(self, path, root, key):
        y, sr, tuning = self.read(path, root)
        if path.parent.name in DRUMS:
            ratio = 1
        else:
            # Keep some natural stretch and ensemble intonation.
            residual = np.clip(tuning, -0.12, 0.12) * 0.32
            ratio = 2 ** ((key - root - tuning + residual) / 12)
        y = soxr.resample(y, sr * ratio, SR, quality="VHQ")
        cut = 25 if key < 54 else min(115, hz(key) * 0.42)
        y = filter_audio(y, cut, "highpass")
        return y / level(y, 0.035 if path.parent.name in DRUMS else 0.095)

    def play(self, instrument, key, seconds, touch, rr, pan):
        attack, release, width = SHAPING[instrument]
        frames = round((seconds + release) * SR)
        if instrument in self.roots or instrument in DRUMS:
            path, root = self.choose(instrument, key, touch, rr)
            y = self.pitch(path, root, key)[:frames]
            frames = len(y)
            if instrument in {"piano", "upright"}:
                y = filter_audio(y, 3150 + touch * 6700)
            if instrument in {"folk", "harmonica"}:
                y = filter_audio(y, 2170 if instrument == "folk" else 2600)
            if instrument in WINDS | BOWED:
                y = y * 0.8
        else:
            y = synth(instrument, key, frames, touch, rr)
        t = np.arange(frames, dtype=np.float32) / SR
        hold = min(seconds, frames / SR - min(release, 0.06))
        shape = envelope(t, attack, hold, min(release, frames / SR - hold))
        return stereo(y * shape[:, None], pan, width)


def synth(instrument, key, frames, touch, rr):
    """Electric tines, tape choir, soft sub pulse and the answering digital glint."""
    t = np.arange(frames) / SR
    p = PI2 * hz(key) * t
    offset = 1.91 * rr
    if instrument == "ribbon":
        # A light bow of detuned partials. Vibrato is shared across both sides.
        sway = 0.095 * np.sin(PI2 * 3.81 * t + offset)

        def ribbon(detune):
            a = p * (1 + detune) + sway + 0.38 * np.sin(PI2 * 0.47 * t)
            return np.sin(a) + 0.24 * np.sin(2 * a + 0.44) + 0.13 * np.sin(3 * a) + 0.09 * np.sin(5 * a)

        center = 0.66 * ribbon(0)
        y = np.column_stack((center + 0.42 * ribbon(-0.004), center + 0.42 * ribbon(0.004)))
        y *= (1 - 0.08 * np.cos(PI2 * 0.32 * t + offset))[:, None]
    elif instrument == "tine":
        # Two close tines beat slowly after the felt hammer falls away.
        bark = (0.24 + touch * 0.95) * np.exp(-6 * t) * np.sin(2.006 * p)
        body = (
            np.sin(p + bark) + 0.17 * np.sin(p * 1.002 + 0.12) + 0.17 * np.sin(2.001 * p) * np.exp(-1.63 * t)
        )
        strike = np.exp(-25 * t) * (0.28 * np.sin(4.89 * p) + 0.12 * np.sin(9.94 * p))
        v = (body + strike) * np.exp(-(0.68 + (key - 55) * 0.009) * t)
        tremolo = 0.11 * np.sin(PI2 * 2.75 * t + offset)
        y = np.column_stack((v * (1 + tremolo), v * (1 - tremolo)))
    elif instrument == "spark":
        v = (np.sin(p) + 0.37 * np.sin(2.004 * p) + 0.092 * np.sin(4.992 * p)) * np.exp(-5 * t)
        y = np.column_stack((v, v))
    elif instrument == "pulse":
        v = np.sin(p + 0.83 * (1 - np.exp(-55 * t))) * np.exp(-11 * t)
        v += 0.32 * np.sin(2 * p) * np.exp(-20 * t)
        y = np.column_stack((v, v))
    else:
        raise ValueError(instrument)
    return (y / level(y)).astype(np.float32)
