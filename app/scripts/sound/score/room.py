"""Short original room cues rendered with the score. No field recording, no voices."""

from __future__ import annotations

import numpy as np
from instruments import PI2, SR, filter_audio


def room_accents(score, size):
    rng = np.random.default_rng(603)
    track = np.zeros((size, 2), np.float32)

    def sound(beat, duration, gain, pan, generator):
        frames = round(duration * SR)
        t = np.arange(frames, dtype=np.float32) / SR
        mono = generator(t)
        mono *= np.minimum(1, np.minimum(t, duration - t) * 170)
        pos = round(score.time(beat) * SR)
        n = min(frames, size - pos)
        track[pos : pos + n] += (mono[:n] * (gain / max(0.01, abs(mono).max())))[:, None] * np.sqrt(
            [1 - pan, 1 + pan]
        )

    def rub(t):
        v = filter_audio(rng.normal(size=len(t)), [1700, 8800], "bandpass")
        u = t / len(t) * SR
        return v * np.sin(u * np.pi) ** 2 * (0.63 + 0.25 * np.cos(t * 114) + 0.13 * np.sin(t * 89))

    def key(t):
        dry = filter_audio(rng.normal(size=len(t)), [780, 5300], "bandpass")
        return np.exp(-t * 77) * (dry + 0.42 * np.sin(t * PI2 * 891) + 0.31 * np.sin(t * PI2 * 354))

    def air(t):
        # Passing air travels across two uncorrelated bands.
        low = filter_audio(rng.normal(size=len(t)), [230, 655], "bandpass")
        high = filter_audio(rng.normal(size=len(t)), [1520, 5030], "bandpass")
        return np.sin(t * np.pi * SR / len(t)) ** 2 * (low + 0.24 * high)

    def chirp(t):
        v = t * SR / len(t)
        swept = 2800 - 740 * v + 320 * np.sin(v * 6.28)
        phase = np.cumsum(PI2 * swept / SR)
        return (np.sin(phase) + 0.23 * np.sin(phase * 2)) * np.sin(v * np.pi) ** 2

    def glint(t):
        return np.exp(-t * 8) * (0.63 * np.sin(PI2 * 2936 * t) + 0.37 * np.sin(PI2 * 1472 * t + 0.1))

    # Time in quarter notes. Avoid UI pitches except in the letter's answering cadence.
    first = 16 if score.album else 0
    name = score.piece.name
    if name == "morning":
        for b in (first + 12.58, first + 66.24, first + 103.68):
            sound(b, 0.118, 0.029, -0.63, chirp)
            sound(b + 0.27, 0.176, 0.024, -0.59, chirp)
        sound(first + 58, 6.0, 0.054, 0.49, air)
    elif name == "evening":
        for start in (first + 12, first + 75):
            sound(start, 4.3, 0.065, -0.67, air)
            sound(start + 2, 5.2, 0.063, 0.67, air)
            for beat in (0, 0.28, 2, 2.29):
                sound(start + 3 + beat, 0.18, 0.052, -0.28 + beat * 0.27, key)
        if score.album:
            sound(142, 0.84, 0.039, -0.39, glint)
    elif name == "daily":
        for at in (first + 14.5, first + 60.0, first + 94.0):
            sound(at, 0.169, 0.064, 0.33, key)
            sound(at + 0.127, 0.53, 0.033, 0.397, glint)
    elif name == "night":
        sound(first + 41, 5.58, 0.048, -0.49, air)
        sound(first + 90, 7.9, 0.034, 0.538, air)
    elif name in ("title", "connection", "comfort"):
        for at in (first + 30.5, first + 95.0):
            sound(at, 0.476, 0.064, -0.478, rub)
            sound(at + 0.56, 0.13, 0.048, -0.39, key)
            if name == "connection":
                sound(at + 0.98, 0.168, 0.068, 0.376, key)
                sound(at + 1.34, 0.371, 0.045, 0.42, rub)
    elif name == "uplift":
        for bar in (1, 3, 6, 11, 14, 25, 29):
            sound(first + 4 * bar + 1.5, 0.136, 0.081, 0.425, key)
            sound(first + 4 * bar + 2.5, 0.146, 0.07, -0.375, key)
    return track
