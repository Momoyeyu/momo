"""Readable eight-subdivision staves and per-track arrangements.

Eight tokens to a bar. '-' sustains a note, '.' leaves air, '/' divides a
beat in two. A plus marks an accent, a trailing comma a softer answer.
"""

from __future__ import annotations

from dataclasses import dataclass, replace

from instruments import midi
from session import Score


@dataclass(frozen=True)
class Piece:
    name: str
    title: str
    english: str
    japanese: str
    bpm: int
    key: str
    swing: float
    space: float


def bar(text: str):
    events = []
    tokens = text.split()
    if len(tokens) != 8:
        raise ValueError(f"Expected eight eighths, got {len(tokens)} in {text}")
    for pulse, value in enumerate(tokens):
        cells = value.split("/")
        length = 0.5 / len(cells)
        for i, item in enumerate(cells):
            if item == "-":
                events[-1][2] += length
                continue
            if item == ".":
                continue
            touch = (
                1.08
                if item.endswith("+")
                else 0.72
                if item.endswith(",")
                else 1.0
                if pulse in (0, 4)
                else 0.91
                if pulse % 2 == 0
                else 0.81
            )
            key = midi(item.rstrip("+,"))
            events.append([pulse * 0.5 + i * length, key, length, touch])
    return events


def staff(text):
    result = [bar(row.strip()) for row in text.strip().split("|")]
    if len(result) not in (4, 8):
        raise ValueError("Use four- or eight-bar phrases")
    return result


def harmony(text: str):
    chords = [tuple(chord.split()) for chord in text.strip().split("|")]
    if any(len(c) != 5 for c in chords) or len(chords) not in (4, 8):
        raise ValueError(text)
    for chord in chords:
        for pitch in chord:
            midi(pitch)
    return chords


class Arrangement(Score):
    """The stand-alone mix gets an opening, a middle eight and a real coda."""

    def __init__(self, piece, album=False):
        super().__init__(
            piece.bpm, 48 if album else 32, swing=piece.swing, space=piece.space, seed=100 + piece.bpm
        )
        self.piece = piece
        self.album = album
        self.sections = []

    def section(self, name, start, length):
        if self.sections and sum(x["bars"] for x in self.sections) != start:
            raise ValueError(name)
        self.sections.append({"section": name, "startBar": start, "bars": length})

    def lead(
        self,
        voice,
        start,
        lines,
        velocity,
        pan,
        *,
        transpose=0,
        gate=0.91,
        db=0.0,
        bus="melody",
        lag=0.0,
        accents=(),
    ):
        for i, phrase in enumerate(lines):
            touch = accents[i % len(accents)] if accents else 1.0
            for beat, key, length, weight in phrase:
                self.note(
                    bus,
                    voice,
                    (start + i) * 4 + beat + lag,
                    key + transpose,
                    max(0.08, length * gate),
                    velocity * weight * touch,
                    pan,
                    db,
                )

    def quote(self, start, theme, gain=0.0):
        for note in theme.notes:
            self.notes.append(replace(note, beat=start * 4 + note.beat, db=note.db + gain))

    def answer(self, start, notes, *, voice="spark", strength=0.125, side=0.32):
        self.phrase("reply", voice, start, notes, strength, side)

    def harmony(self, voice, start, chords, figure, velocity, pan, *, hold=1.5, bus="harmony", octave=0):
        for i, chord in enumerate(chords):
            for beat, pitch, accent in figure:
                self.note(
                    bus,
                    voice,
                    (start + i) * 4 + beat,
                    midi(chord[pitch]) + octave,
                    min(hold, 4.18 - beat),
                    velocity * accent,
                    pan,
                )

    def pads(self, start, chords, strength=0.103, voice="ribbon", indices=(1, 2, 3), pan=0.08):
        for i, chord in enumerate(chords):
            self.chord(
                "harmony",
                voice,
                4 * (start + i) + 0.02,
                " ".join(chord[j] for j in indices),
                3.91,
                strength,
                pan,
                roll=0.042,
            )

    def bass(self, voice, start, chords, strength=0.41, *, length=2.84, side=-0.07):
        for i, chord in enumerate(chords):
            self.note(
                "pulse",
                voice,
                4 * (start + i) + 0.012,
                chord[0],
                length,
                strength * (1 if i % 2 == 0 else 0.9),
                side,
            )

    def ending(self, chord, *, piano="piano", high="D5", low="D2", tail="concert"):
        t = self.bars * 4 - 4
        self.note("pulse", piano, t, low, 3.9, 0.405, -0.06)
        self.chord("harmony", piano, t + 0.034, chord, 3.89, 0.322, -0.19, roll=0.052)
        self.note("melody", tail, t + 0.44, high, 3.53, 0.352, 0.236)

    def complete(self):
        if sum(s["bars"] for s in self.sections) != self.bars:
            raise ValueError(f"Sections do not span {self.piece.name}")
        return self
