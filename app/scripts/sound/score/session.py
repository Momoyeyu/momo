"""Score events and the offline mix console. All times on the score are quarter notes."""

from __future__ import annotations

import random
from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
from math import pi, sin

import numpy as np
import pyloudnorm as pyln
from scipy import signal

from instruments import SR, Bank, filter_audio, midi
from room import room_accents

BUS = ("melody", "reply", "harmony", "pulse")
SEND = {
    "piano": 0.25,
    "upright": 0.17,
    "tine": 0.18,
    "strings": 0.32,
    "cello": 0.26,
    "plucked": 0.20,
    "viola": 0.23,
    "clarinet": 0.23,
    "flute": 0.28,
    "harmonica": 0.25,
    "folk": 0.16,
    "harp": 0.31,
    "concert": 0.33,
    "marimba": 0.25,
    "vibes": 0.31,
    "glock": 0.40,
    "spark": 0.38,
    "pulse": 0.02,
    "ribbon": 0.36,
    "bass": 0.085,
    "cajon": 0.12,
    "shaker": 0.15,
}


@dataclass(frozen=True)
class Note:
    bus: str
    instrument: str
    key: int
    beat: float
    duration: float
    velocity: float
    pan: float
    db: float


class Score:
    def __init__(self, bpm: int, bars: int, *, swing=0.0, space=1.0, seed=23):
        self.bpm, self.bars = bpm, bars
        self.swing, self.space = swing, space
        self.notes: list[Note] = []
        self.rng = random.Random(seed)

    def note(self, bus, instrument, beat, name, duration, velocity, pan=0.0, db=0.0):
        key = midi(name) if isinstance(name, str) else name
        if beat >= self.bars * 4 or not 0 < velocity <= 1.0 or duration <= 0:
            raise ValueError((instrument, beat, key, duration, velocity))
        # Retain the accent and timing of the written part when exporting MIDI.
        dynamic = velocity * self.rng.uniform(0.955, 1.045)
        self.notes.append(Note(bus, instrument, key, beat, duration, dynamic, pan, db))

    def phrase(self, bus, voice, bar, line, velocity, pan=0.0, db=0.0):
        """Tuples hold (offset, pitch, length, optional strength)."""
        for start, key, length, *accent in line:
            strength = accent[0] if accent else 1.0
            self.note(bus, voice, bar * 4 + start, key, length, velocity * strength, pan, db)

    def chord(self, bus, voice, beat, keys, duration, velocity, pan=0.0, db=0.0, roll=0.011):
        notes = keys.split()
        for i, name in enumerate(notes):
            d = i * roll
            extent = i / max(1, len(notes) - 1)
            self.note(
                bus,
                voice,
                beat + d,
                name,
                duration - d,
                velocity * (0.84 + extent * 0.16),
                pan + 0.19 * (extent - 0.5),
                db,
            )

    def time(self, beat):
        # Breathe inside phrases. Every bar still starts at the advertised sample.
        lean = self.swing * sin(pi * beat) ** 2
        breath = 0.028 * sin(pi * beat / 4) * (1 - 0.61 * sin(pi * beat / 16))
        return (beat + lean + breath) * (60 / self.bpm)


def db_gain(db):
    return 10 ** (db / 20)


def lufs(y):
    return pyln.Meter(SR).integrated_loudness(y)


@lru_cache(maxsize=4)
def room(space):
    """Small wood room. Early bounces give distance, the dark tail dies first at the top."""
    rng = np.random.default_rng(8428)
    n = int(SR * 2.1 * space)
    ir = np.zeros((n, 2), np.float32)
    for side in range(2):
        for ms, gain in [(13, 0.34), (21, -0.23), (29, 0.245), (45, 0.19), (62, -0.14), (78, 0.1)]:
            ir[int(SR * (ms + rng.uniform(-3, 3)) * space / 1000), side] = gain
    ir = filter_audio(ir, 7200)
    t = np.arange(n) / SR / space
    noise = rng.standard_normal((n, 2)).astype(np.float32)
    for lo, hi, rt60, weight in [(105, 720, 1.83, 0.18), (720, 3800, 1.52, 0.32), (3800, 12000, 0.88, 0.27)]:
        reflection = filter_audio(noise, [lo, hi], "bandpass")
        reflection *= (np.clip((t - 0.028) * 32, 0, 1) * np.exp(-6.91 * t / rt60))[:, None]
        ir += weight * reflection / np.linalg.norm(reflection[:, 0])
    return ir


def mix(score: Score, bank: Bank, *, loop=False, tail=4.0, target=-21.5):
    """Wrap *all* dry tails and late reflections for loops. Do not fade the seam."""
    pad = round(6 * SR)
    length = round((score.time(score.bars * 4) + (0 if loop else tail)) * SR)
    size = (length + pad, 2)
    stems = {name: np.zeros(size, np.float32) for name in BUS}
    sends = np.zeros(size, np.float32)
    choices = Counter()
    rng = random.Random(14)
    for note in sorted(score.notes, key=lambda x: x.beat):
        inst = note.instrument
        choices[inst, note.key] += 1
        seconds = score.time(note.beat + note.duration) - score.time(note.beat)
        weather = rng.uniform(-0.011, 0.012) + (0.008 if note.bus == "melody" else 0.0)
        start = round(SR * max(0.003, score.time(note.beat) + weather))
        y = bank.play(inst, note.key, seconds, note.velocity, choices[inst, note.key], note.pan)
        y *= note.velocity * db_gain(note.db)
        stop = min(size[0], start + len(y))
        stems[note.bus][start:stop] += y[: stop - start]
        sends[start:stop] += y[: stop - start] * SEND[inst]
    gestures = room_accents(score, size[0])
    stems["foley"] = gestures
    sends += gestures * 0.35
    ir = room(score.space)
    mid = sends.mean(axis=1)
    # Partially cross-feed stereo reflections without summing out-of-phase sources.
    echoes = signal.oaconvolve(mid[:, None] * 0.52 + sends * 0.48, ir, axes=0)[: size[0]]
    stems["room"] = echoes
    for name, x in stems.items():
        x = filter_audio(x, 29, "highpass")
        # Open the highs above the most crowded bass/low-mid register, without
        # widening the center bass or using a blanket peak-normalizing limiter.
        if name not in ("pulse", "foley"):
            x += 0.59 * filter_audio(x, 2400, "highpass", order=1)
        elif name == "pulse":
            x += 0.17 * filter_audio(x, 1750, "highpass", order=1)
        if loop:
            x[:pad] += x[length:]
        else:
            x[length - SR : length] *= np.linspace(1, 0, SR)[:, None]
        stems[name] = x[:length]
    clean = sum(stems.values())
    gain = db_gain(target - lufs(clean))
    limited = max(abs(clean.min()), abs(clean.max())) * gain
    # Use the gain-matched source as-is unless a transient would breach -3 dB.
    if limited > 0.707:
        gain *= 0.707 / limited
    for stem in stems.values():
        stem *= gain
    return sum(stems.values()), stems
