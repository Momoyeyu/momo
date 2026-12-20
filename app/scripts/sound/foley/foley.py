"""Render original, deterministic interaction cues from impacts, fibres and resonant bodies."""

from __future__ import annotations

import argparse
import json
import math
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

import numpy as np
import pyloudnorm as pyln
import soundfile as sf
from scipy import signal

RATE = 48_000
METER = pyln.Meter(RATE)
TAU = math.tau
TAP = ("tap", "tap-2", "tap-3", "tap-4")
PALETTES = ("warm", "glass")


@dataclass(frozen=True)
class Spec:
    seconds: float
    loudness: float


# Targets are K-weighted energies in a 400 ms window for short cues.
# Long gestures may have quieter tails. Frequent sounds stay behind speech.
CUES = {
    **{key: Spec(0.148, -32.5) for key in TAP},
    "confirm": Spec(0.315, -27.0),
    "cancel": Spec(0.254, -28.0),
    "on": Spec(0.198, -29.5),
    "off": Spec(0.193, -30.0),
    "phone-in": Spec(0.410, -26.0),
    "phone-out": Spec(0.382, -27.0),
    "boot": Spec(0.890, -24.0),
    "home": Spec(0.681, -26.0),
    "complete": Spec(0.880, -24.8),
    "notify": Spec(0.435, -26.5),
    "memory-save": Spec(0.543, -26.8),
    "memory-recall": Spec(0.480, -29.0),
    "heart": Spec(0.918, -25.2),
    "clock": Spec(0.758, -26.7),
    "send": Spec(0.251, -30.5),
}


def n(seconds):
    return round(seconds * RATE)


def gain(db):
    return 10 ** (db / 20)


def loudness(audio):
    padded = np.pad(audio, ((0, max(0, n(0.4) - len(audio))), (0, 0)))
    return float(METER.integrated_loudness(padded))


def peak(audio):
    """Estimate the intersample peak by oversampling 4× per channel."""
    return float(np.max(np.abs(signal.resample_poly(audio, 4, 1, axis=0))))


def filtered(x, band):
    sos = signal.butter(2, band, "bandpass", fs=RATE, output="sos")
    y = signal.sosfilt(sos, x)
    return y / max(np.std(y), 1e-8)


def level(y):
    return y / max(np.amax(np.abs(y)), 1e-8)


def edge(t, attack):
    return np.sin(np.clip(t / attack, 0, 1) * TAU / 4) ** 2


def pitch(midi):
    return 440 * 2 ** ((midi - 69) / 12)


# Relative frequencies, amplitudes and ring times for differently damped resonators.
# A mode's radiation time is independent of its share of the impact.
BODIES = {
    "maple": ((1, 1, 1), (1.66, 0.63, 0.72), (2.78, 0.37, 0.91), (4.13, 0.16, 0.5), (6.71, 0.11, 0.3)),
    "cap": ((1, 1, 1), (1.37, 0.57, 0.65), (1.94, 0.44, 0.5), (3.52, 0.13, 0.85), (6.83, 0.15, 0.44)),
    "china": ((1, 1, 1), (1.033, 0.58, 0.82), (2.31, 0.5, 0.61), (3.88, 0.22, 0.36), (5.30, 0.18, 0.32)),
    "crystal": ((1, 1, 1), (1.004, 0.46, 0.93), (2.694, 0.45, 0.59), (4.61, 0.19, 0.36), (6.92, 0.1, 0.22)),
    "felt": ((1, 1, 1), (2.003, 0.36, 0.88), (3.017, 0.15, 0.56), (4.066, 0.079, 0.31), (6.14, 0.034, 0.29)),
}


class Scene:
    def __init__(self, palette, key):
        self.cue = key
        self.glass = palette == "glass"
        seed = sha256(f"momo/{palette}/{key}".encode("ascii")).digest()[:8]
        self.rng = np.random.default_rng(int.from_bytes(seed, "big"))
        self.audio = np.zeros((n(CUES[key].seconds), 2))

    def place(self, start, y, volume, pan=0):
        offset = n(start)
        if not 0 <= offset < len(self.audio):
            raise ValueError(f"Layer starts outside {self.cue}: {start}")
        y = y[: len(self.audio) - offset]
        # Equal power, with a shallow stage to keep UI on the desk.
        angle = (np.clip(pan, -0.55, 0.55) + 1) * TAU / 8
        self.audio[offset : offset + len(y)] += (volume * y)[:, None] * np.column_stack(
            (np.cos(angle), np.sin(angle))
        )

    def impact(self, start, material, frequency, duration, volume, pan=0, attack=0.001):
        t = np.arange(n(duration)) / RATE
        y = np.zeros_like(t)
        # A slightly stiffer contact at the beginning relaxes into the body.
        transient = 0.000012 if material in ("felt", "crystal") else 0.00021
        displacement = t + transient * (1 - np.exp(-t * 350))
        for ratio, strength, ring in BODIES[material]:
            f = frequency * ratio
            if f > 14_000:
                continue
            wave = np.sin(TAU * f * displacement + self.rng.uniform(-1, 1))
            y += strength * wave * np.exp(-4.65 * t / (ring * duration))
        envelope = edge(t, attack) * edge(duration - t, duration * 0.14)
        self.place(start, level(y * envelope), volume, pan)

    def rub(self, start, duration, band, volume, pan=0, skew=0.2, texture=0.4):
        # Irregular, soft friction. Its peak can occur at any point in the stroke.
        t = np.arange(n(duration)) / RATE
        env = np.where(t < duration * skew, t / (duration * skew), (1 - t / duration) / (1 - skew))
        env = np.sin(np.clip(env, 0, 1) * TAU / 4) ** 2
        count = max(3, n(duration) // 135)
        pressure = np.interp(
            t, np.linspace(0, duration, count), self.rng.uniform(1 - texture, 1 + texture, count)
        )
        breath = filtered(self.rng.normal(size=len(t)), band)
        self.place(start, breath * env * pressure, volume, pan)

    def page(self, start, duration, volume, reverse=False):
        # Three short creases frame the long flex. A few incoherent fibres
        # at each crease keep paper separate from the pitched instrument.
        direction = -1 if reverse else 1
        self.rub(start, duration, (270, 1210), volume * 0.076, skew=0.36 if reverse else 0.58)
        self.rub(
            start + duration * 0.18, duration * 0.66, (1470, 4200), volume * 0.048, direction * 0.13, 0.48
        )
        for p, strength in ((0.13, 0.43), (0.37, 0.25), (0.71, 0.34)):
            at = start + (1 - p if reverse else p) * duration
            pan = (p - 0.45) * 0.48
            self.rub(at, 0.026, (1850, 7130), volume * strength * 0.136, pan, 0.2)
            self.impact(at, "cap", 391 + 328 * p, 0.03, strength * volume * 0.56, pan)
            for _ in range(6):
                self.impact(
                    at + self.rng.uniform(0.001, 0.017),
                    "cap",
                    self.rng.uniform(490, 2310),
                    self.rng.uniform(0.004, 0.011),
                    strength * volume * 0.23,
                    pan,
                    0.00022,
                )

    def pencil(self, start, volume):
        # A short downstroke and longer return, with a little slip at the tip.
        for offset, length, pan in ((0.0, 0.043, -0.08), (0.039, 0.077, 0.07)):
            at = start + offset
            self.rub(at, length, (1200, 4700), volume * 0.28, pan, 0.47, 0.65)
            self.rub(at, length, (650, 1400), volume * 0.15, pan, 0.34)
            self.impact(at, "maple", 795, 0.025, volume * 0.52, pan)
            self.rub(at, length * 0.82, (2630, 2840), volume * 0.09, pan, 0.61)

    def key(self, at, root, volume, pan=0, pressed=True):
        # The finger, the key cap, and finally the small return spring.
        self.impact(at, "cap", root * 0.53, 0.078, volume * (0.31 if self.glass else 0.54), pan, 0.0017)
        self.rub(at, 0.021, (1120, 5120), volume * 0.108, pan, 0.1)
        if self.glass:
            self.impact(at + 0.001, "china", root * 1.83, 0.119, volume * 0.83, pan, 0.0016)
            self.impact(at + 0.002, "crystal", root * 3.31, 0.081, volume * 0.18, pan)
        else:
            self.impact(at + 0.001, "maple", root * 0.91, 0.087, volume * 0.76, pan)
            self.rub(at + 0.003, 0.038, (322, 1450), volume * 0.085, pan, 0.22)
        seat = at + (0.018 if pressed else 0.031) + self.rng.uniform(-0.004, 0.004)
        self.impact(seat, "cap", root * (0.74 if pressed else 1.10), 0.046, volume * 0.27, pan + 0.035)
        self.rub(seat, 0.018, (1630, 5720), volume * 0.055, pan + 0.035, 0.09)

    def note(self, at, midi, volume, duration, pan=0):
        f = pitch(midi)
        if self.glass:
            self.impact(at, "crystal", f, duration, volume * 0.77, pan, 0.0022)
            self.impact(at + 0.003, "china", f * 2, duration * 0.65, volume * 0.34, pan * 0.68, 0.0038)
        else:
            self.impact(at, "felt", f, duration, volume * 0.89, pan, 0.0038)
            self.impact(at + 0.0025, "maple", f * 1.99, duration * 0.41, volume * 0.28, pan, 0.0018)
        self.rub(at, 0.049, (1000, 3800), volume * 0.039, pan, 0.1)

    def bow(self, at, length, volume, reverse=False):
        if self.glass:
            self.rub(at, length, (650, 1890), volume * 0.071, -0.14, 0.37)
            self.rub(at + length * 0.22, length * 0.75, (2000, 6800), volume * 0.027, 0.13, 0.62)
            for offset, frequency in ((0.19, 876), (0.37, 1324), (0.48, 1712)):
                t = at + (1 - offset if reverse else offset) * length
                self.impact(t, "china", frequency, 0.14, volume * 0.113, (offset - 0.28) * 0.6, 0.011)
        else:
            self.page(at, length, volume, reverse)

    def transport(self, rewind=False):
        # Small recorder underneath the opening and closing gestures. As
        # its wheel reaches speed it settles at the tonic, an octave below D5.
        t = np.arange(n(0.275)) / RATE
        speed = (1 - np.exp(-27 * t)) * (1 + 0.007 * np.sin(TAU * 9.5 * t) + 0.001 * np.sin(TAU * 28.1 * t))
        cycles = np.cumsum(speed[::-1] if rewind else speed) * pitch(62) / RATE
        motor = np.sin(TAU * cycles) + 0.16 * np.sin(2 * TAU * cycles)
        head = filtered(self.rng.standard_normal(len(t)), (470, 1010))
        tape = filtered(self.rng.standard_normal(len(t)), (1290, 3980))
        env = edge(t, 0.011) * edge(0.275 - t, 0.11)
        self.place(0.001, env * (0.24 * motor + 0.13 * head + 0.075 * tape), 0.16)
        self.impact(0.002, "cap", 291, 0.035, 0.14)
        self.impact(0.030, "cap", 441, 0.037, 0.11)
        self.audio = np.tanh(self.audio * 1.16) / 1.16

    def render(self):
        key = self.cue
        if key in TAP:
            # Each take has a distinct root, texture, phase and key return.
            pos = TAP.index(key)
            root = (537, 490, 564, 510)[pos]
            self.key(0.0004, root, 0.92, pressed=pos != 2)
            self.rub(0.014, 0.060, (720, 2310), 0.023 if self.glass else 0.041, skew=0.31)
        elif key in ("on", "off"):
            on = key == "on"
            self.key(0.0004, 459 if on else 621, 0.79, -0.04)
            self.rub(0.010, 0.052, (570, 2580), 0.062, skew=0.58)
            self.key(0.048 if on else 0.055, 694 if on else 386, 1.05, 0.06, False)
        elif key in ("confirm", "cancel"):
            yes = key == "confirm"
            self.key(0.0004, 491 if yes else 531, 1, -0.035)
            self.bow(0.013, 0.118, 0.265, reverse=not yes)
            if yes:
                self.note(0.033, 69, 0.52, 0.212, -0.06)
                self.note(0.087, 74, 0.38, 0.204, 0.075)
            else:
                self.impact(0.062, "maple", 292, 0.152, 0.54)
                self.rub(0.064, 0.095, (420, 1570), 0.038)
        elif key in ("phone-in", "phone-out"):
            opening = key == "phone-in"
            self.key(0.0004, 481 if opening else 590, 0.61)
            self.bow(0.014, 0.244 if opening else 0.212, 0.62, reverse=not opening)
            self.note(0.031, 66 if opening else 69, 0.49, 0.238, -0.07)
            self.note(0.132, 69 if opening else 62, 0.56, 0.243, 0.08)
            self.key(0.173, 537 if opening else 352, 0.34)
        elif key == "send":
            self.key(0.0004, 544, 0.67)
            self.bow(0.009, 0.174, 0.57)
            self.impact(0.086, "felt", 659, 0.145, 0.43, 0.12, 0.003)
        elif key == "memory-save":
            self.pencil(0.001, 0.31)
            self.key(0.122, 460, 0.67, 0.04)
            self.note(0.135, 74, 0.61, 0.37, 0.04)
            self.note(0.219, 69, 0.24, 0.29, 0.15)
        elif key == "memory-recall":
            self.note(0.002, 76, 0.43, 0.28, -0.065)
            self.note(0.098, 78, 0.34, 0.35, 0.06)
            self.bow(0.013, 0.172, 0.25, reverse=True)
        elif key == "notify":
            self.rub(0.001, 0.054, (210, 530), 0.11)
            self.note(0.004, 74, 0.7, 0.221, -0.06)
            self.note(0.089, 69, 0.49, 0.284, 0.09)
            self.impact(0.103, "maple", 444, 0.177, 0.16)
        elif key == "clock":
            self.key(0.001, 651, 0.51, -0.11)
            self.key(0.116, 447, 0.37, 0.11, False)
            self.impact(0.209, "cap", 763, 0.041, 0.22, -0.06)
            self.note(0.234, 74, 0.67, 0.468, -0.03)
            self.impact(0.287, "china", 1174, 0.412, 0.2)
        elif key == "heart":
            for at, weight in ((0.001, 1), (0.159, 0.77)):
                self.impact(at, "maple", 131, 0.238, weight * 0.77, attack=0.009)
                self.impact(at, "felt", 196, 0.225, weight * 0.34, attack=0.009)
                self.rub(at, 0.114, (180, 1100), weight * 0.09, skew=0.21)
            self.bow(0.06, 0.363, 0.37)
            self.note(0.183, 74, 0.43, 0.489, -0.07)
            self.note(0.316, 69, 0.5, 0.540, 0.07)
        elif key == "home":
            self.bow(0.002, 0.33, 0.49, reverse=True)
            self.note(0.015, 76, 0.47, 0.338, 0.15)
            self.note(0.121, 69, 0.43, 0.395, -0.09)
            self.key(0.231, 310, 0.86, -0.08)
            self.impact(0.227, "maple", 192, 0.316, 0.50)
        elif key in ("boot", "complete"):
            start = key == "boot"
            self.key(0.0004, 382 if start else 546, 0.7)
            self.bow(0.011, 0.363 if start else 0.263, 0.33)
            notes = (62, 57, 64, 66) if start else (74, 69, 76, 78)
            for i, (when, midi) in enumerate(zip((0.013, 0.118, 0.262, 0.341), notes)):
                self.note(when, midi, (0.61, 0.43, 0.45, 0.56)[i], 0.495, (-0.1, -0.06, 0.05, 0.12)[i])
            self.note(0.356, notes[3] - 12, 0.23, 0.452, 0.02)
        else:
            raise ValueError(key)
        if key in ("boot", "home"):
            self.transport(rewind=key == "home")
        return self.finish(CUES[key].loudness)

    def finish(self, target):
        """Add short desk reflections, set level, then quantize exactly once."""
        wet = np.zeros_like(self.audio)
        for delay, strength, spread in [
            (0.0064, 0.14, 0.76),
            (0.0113, 0.115, 0.84),
            (0.0197, 0.071, 0.95),
            (0.0269, 0.065, 0.79),
            (0.0401, 0.05, 0.68),
        ]:
            # Keep early wall reflections asymmetric and quieter than direct sound.
            for ch in (0, 1):
                d = n(delay + 0.0018 * ch)
                wet[d:, ch] += self.audio[:-d, 1 - ch] * strength * (spread if ch else 1)
        self.audio += signal.sosfilt(signal.butter(2, 3900, fs=RATE, output="sos"), wet, axis=0)
        y = signal.sosfilt(signal.butter(2, 87, "highpass", fs=RATE, output="sos"), self.audio, axis=0)
        y = signal.sosfilt(signal.butter(3, 10_700, fs=RATE, output="sos"), y, axis=0)
        y *= edge(np.arange(len(y))[::-1] / RATE, 0.021)[:, None]
        y *= gain(target - loudness(y))
        y *= min(1, gain(-8.3) / peak(y))
        # Half-LSB triangular dither, seeded per material and gesture.
        noise = (self.rng.random(y.shape) - self.rng.random(y.shape)) / 65536
        pcm = np.rint((y + noise) * 32768).astype("int16")
        pcm[:4] = 0
        pcm[-4:] = 0
        return pcm


def render_library(output):
    output.mkdir(parents=True, exist_ok=True)
    manifest = {}
    for palette in PALETTES:
        for key in CUES:
            stem = f"{palette}-{key}.wav"
            pcm = Scene(palette, key).render()
            sf.write(output / stem, pcm, RATE, subtype="PCM_16")
            x = pcm.astype(float) / 32768
            manifest[f"{palette}/{key}"] = {
                "file": stem,
                "frames": len(pcm),
                "sampleRate": RATE,
                "peak": round(float(np.max(np.abs(x))), 6),
                "rms": round(float(np.mean(x * x) ** 0.5), 6),
                "lufs": round(loudness(x), 3),
                "truePeak": round(20 * math.log10(peak(x)), 3),
            }
    return manifest


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    folder = parser.parse_args().output
    entries = render_library(folder)
    print(json.dumps(entries, indent=2))
