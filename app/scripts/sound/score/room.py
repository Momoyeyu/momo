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
    elif name == "lamp":
        # A paper edge and an almost inaudible pair of wooden switch sounds.
        for start in (first + 13.6, first + 62.5, first + 113.8):
            sound(start, 0.72, 0.038, 0.36, rub)
            sound(start + 0.437, 0.112, 0.029, 0.286, key)
        if score.album:
            sound(189.04, 0.085, 0.042, -0.193, key)
            sound(189.19, 0.121, 0.026, -0.183, key)
    elif name == "summer":
        # A little air through the open window. The small noises are not voices.
        for at, side in ((first + 11.35, 0.52), (first + 55.6, -0.54), (first + 96.2, 0.32)):
            sound(at, 6.28, 0.044, side, air)
        for at in (first + 30.5, first + 78.66):
            sound(at, 0.094, 0.021, -0.54, chirp)
            sound(at + 0.27, 0.102, 0.018, -0.47, chirp)
    elif name == "window":
        sound(first + 8.4, 4.6, 0.058, -0.55, air)
        sound(first + 59.8, 0.7, 0.061, 0.37, rub)
        sound(first + 64.2, 5.2, 0.036, 0.56, air)
        if score.album:
            sound(178.7, 0.87, 0.064, -0.34, rub)
    elif name == "early":
        # Her desk rhythm lands half a beat before the piano.
        for bar in (0, 3, 10, 15, 21, 26):
            start = first + 4 * bar
            sound(start, 0.111, 0.072, -0.38, key)
            sound(start + 0.487, 0.137, 0.044, -0.33, key)
            if bar in (3, 15):
                sound(start + 2.4, 0.71, 0.054, 0.39, rub)
        if score.album:
            sound(187.5, 0.11, 0.058, 0.23, key)
    elif name == "uplift":
        for bar in (1, 3, 6, 11, 14, 25, 29):
            sound(first + 4 * bar + 1.5, 0.136, 0.081, 0.425, key)
            sound(first + 4 * bar + 2.5, 0.146, 0.07, -0.375, key)
    return track
