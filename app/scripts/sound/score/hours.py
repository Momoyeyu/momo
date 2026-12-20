"""Daylight swing and a slow night song. The same four notes change hands."""

from instruments import midi
from motif import cafe, moon
from notation import Arrangement, Piece, harmony, staff
from themes import ARRIVE, HEART, QUESTION

DAY = Piece("daily", "同频日常", "In Phase", "同じ波長の日々", 84, "D major", 0.083, 0.74)
NIGHT = Piece("night", "夜间微光", "Afterglow", "夜の残光", 64, "B minor", 0.0, 1.42)

LUNCH = harmony("""
G2 F#3 B3 D4 A4 | G2 F3 A#3 D4 G4 | F#2 E3 A3 C#4 F#4 | B1 D3 A3 C#4 F#4 |
E2 G3 B3 D4 F#4 | A1 G3 B3 C#4 E4 | D2 F#3 B3 C#4 E4 | D2 F#3 A3 C4 E4
""")
HUM = staff("""
. . . B4 D5 . B4 A4 | G4 - . F4 A#4 - A4 G4 |
. . A4 - . C#5 . E5 | D5 - . B4 . . . . |
. . E4 G4 B4 - . D5 | . . C#5 - B4 A4 . E4 |
F#4 - D4 - - . . A4, | . C5 A4 . . F#4 A4 .
""")
CROSSING = harmony("""
E2 B2 G3 D4 F#4 | A1 E3 G3 B3 C#4 | D2 A2 F#3 B3 E4 | D2 C3 F#3 A3 E4 |
G2 D3 F#3 B3 D4 | G2 D3 F3 A#3 D4 | F#2 D3 A3 B3 D4 | A1 G3 A3 B3 E4
""")
CUPS = staff("""
G4 - . B4 . D5 E5 F#5 | . E5 C#5 - . . A4 - |
F#4 - A4 - . . . . | . . E4 F#4 . A4 C5 . |
B4 . D5 F#5 - . D5 B4 | A#4 - . D5 - . F5 D5 |
A4 - F#4 . E4 - D4 . | . A3 D4 . E4 - . .
""")
RIPPLE = staff("""
D5 - . . A4 . E5 F#5 | . C#5 . . G4 - A4 . |
B4 - . A4 F#4 A4 B4 . | A4 - C#5 - . . . . |
. G4 B4 . D5 B4 . F#5 | A4 - . . . F#4 D4 . |
E4 . G4 B4 . A4 E5 - | . C#5 - . . . . .
""")
SOLO = staff("""
. . . E4 G4 A4 B4 . | . . D5 - C#5 B4 G4 . |
F#4 . F#4/A4 B4 . D5 A4 . | . . C5 - . C5 E5 F#5 |
. D5 B4 . G4 - . . | F4 - A#4 . D5 G5 F5 D5 |
. . A4 - B4 F#4 E4 D4 | . . E4 - A4 . . E5,
""")
CAFE_CODA = staff("""
. B4 D5 . F#5 . A5 F#5 | F5 . D5 . . A#4 G4 F4 |
F#4 - . A4 B4 - . . | D5 B4 . A4 F#4 - . . |
G4 - B4 D5 . E5 G5 E5 | C#5 - . . . B4 A4 - |
D5 - . A4 . E5 F#5 - | . . . . . . . .
""")


def brush(x, bar, i, energy):
    """One two-bar hand pattern, with the downbeat absent on the turn."""
    for j in range(8):
        if (i % 4 == 3 and j in (4, 5, 7)) or (i == 6 and j in (2, 3)):
            continue
        x.note(
            "pulse",
            "shaker",
            4 * bar + j / 2,
            42 + j % 2,
            0.11,
            [0.039, 0.031, 0.053, 0.029, 0.034, 0.026, 0.056, 0.031][j] * energy,
            0.365,
        )
    for k in (0, 1.5, 2.5, 3) if i % 2 == 0 else (0, 1, 2, 3.5):
        if i == 7 and k >= 2:
            continue
        hand = 36 if k in (0, 2, 2.5) else 37 if i in (1, 7) else 38
        x.note("pulse", "cajon", 4 * bar + k, hand, 0.165, (0.152 if k == int(k) else 0.09) * energy, -0.175)


def rhythm(x, start, progression, power, *, sparse=False):
    for i, row in enumerate(progression):
        b = start + i
        # Left hand and bass guitar occupy different octaves.
        chord = " ".join(row[1:])
        if not sparse or i % 2 == 1:
            brush(x, b, i, power)
        x.note("pulse", "bass", b * 4, row[0], 1.59, power * 0.495, -0.047)
        if i % 4 != 3:
            neighbour = midi(progression[(i + 1) % len(progression)][0])
            x.note("pulse", "bass", b * 4 + 2, midi(row[0]) + 7, 0.78, power * 0.391, 0.02)
            x.note(
                "pulse",
                "bass",
                b * 4 + 3.5,
                neighbour + (-1 if i % 2 == 0 else 1),
                0.31,
                power * 0.321,
                -0.04,
            )
        delay = (0.48, 0.0, 1.0, 0.49)[i % 4] if not sparse else 0.04
        x.chord(
            "harmony",
            "tine",
            4 * b + delay,
            chord,
            1.17 if not sparse else 2.25,
            power * 0.251,
            0.22,
            roll=0.021,
        )
        if not sparse and i not in (2, 7):
            x.chord("harmony", "tine", 4 * b + 2.52, chord, 0.462, power * 0.20, 0.25)
        if i in (1, 3, 6):
            x.answer(
                b,
                [(2.5, row[3], 0.23, 0.85), (3.02, row[4], 0.46)],
                voice="marimba",
                strength=0.221 * power,
                side=-0.36,
            )


def daily(album):
    x = Arrangement(DAY, album)
    at = 4 if album else 0
    if album:
        x.section("count in", 0, 4)
        x.lead("upright", 0, HUM[4:], 0.435, -0.11)
        rhythm(x, 0, LUNCH[4:], 0.91, sparse=True)
    x.section("table", at, 8)
    x.quote(at, cafe())
    x.section("crossing", at + 8, 8)
    x.lead("upright", at + 8, HUM, 0.542, -0.07, gate=0.821, accents=(1.0, 0.92, 0.92, 0.86))
    rhythm(x, at + 8, LUNCH, 0.96)
    x.lead(
        "clarinet",
        at + 8,
        staff("""
    D4 - - . . . . . | . . . . . . D4 - |
    C#4 - - . . . . . | . . B3 D4 F#4 - . .
    """),
        0.158,
        0.372,
        bus="reply",
    )
    x.section("offbeat", at + 16, 8)
    rhythm(x, at + 16, CROSSING, 0.856, sparse=True)
    x.lead("vibes", at + 16, CUPS, 0.341, -0.179, gate=0.745)
    for i in (1, 3, 5, 7):
        x.note("reply", "upright", (at + 16 + i) * 4 + 1, CROSSING[i][3], 1.8, 0.28, 0.33)
    if album:
        x.section("middle eight", 28, 8)
        x.lead("upright", 28, SOLO, 0.565, -0.076, gate=0.827)
        x.lead("viola", 28, CUPS, 0.154, 0.36, bus="reply")
        rhythm(x, 28, CROSSING, 1.064)
        x.section("head", 36, 4)
        rhythm(x, 36, HEART[:4], 1.0)
        x.lead("marimba", 36, RIPPLE[:4], 0.412, 0.047)
        x.lead("upright", 36, RIPPLE[:4], 0.311, -0.167, transpose=-12, bus="reply")
        x.section("last cup", 40, 8)
        x.lead("upright", 40, CAFE_CODA, 0.532, -0.111)
        rhythm(x, 40, ARRIVE[:6], 0.91)
        x.chord("harmony", "tine", 184, "F#3 A3 C#4 E4", 2.11, 0.296, 0.248)
        x.ending("A3 B3 E4 F#4", piano="upright", high="D5", tail="vibes")
    else:
        x.section("refill", 24, 8)
        rhythm(x, 24, HEART, 0.956)
        x.lead("upright", 24, RIPPLE, 0.525, -0.1, gate=0.874)
        x.lead("viola", 24, QUESTION[:4], 0.225, 0.39, transpose=-12, bus="reply", gate=0.56)
        x.answer(31, [(2.6, "E5", 0.419), (3.18, "F#5", 0.52)], voice="vibes", strength=0.181)
    return x.complete()


SHADOW = harmony("""
B2 F#3 A3 C#4 D4 | A2 E3 A3 C#4 E4 | G2 D3 F#3 B3 A4 | F#2 C#3 E3 A3 F#4 |
E2 B2 D3 G3 B3 | D2 A2 D3 F#3 E4 | G2 D3 F#3 B3 D4 | F#2 C#3 F#3 A#3 E4
""")
REFLECTION = harmony("""
G2 D3 G3 A3 B3 | D2 A2 F#3 A3 E4 | E2 B2 D3 G3 A3 | B1 F#2 D3 A3 C#4 |
G2 D3 B3 D4 F#4 | F#2 C#3 A3 C#4 E4 | E2 B2 E3 G3 D4 | F#2 C#3 F#3 A#3 E4
""")
DISTANT = staff("""
. . . F#4 D5 - - . | E5 - . . . C#5 A4 - |
. B4 . . F#4 - . . | A4 - - . C#5 - . . |
. D5 B4 - . G4 E4 . | . . F#4 - - . . . |
G4 - B4 - D5 - . . | C#5 - - A#4 F#4 - . .
""")
NIGHT_LIGHT = staff("""
. . B4 - - . . D5 | A4 - . F#4 . . . . |
. E4 G4 - B4 - . . | D5 - - . . C#5 B4 - |
. . A4 B4 D5 - F#5 - | E5 - - . A4 . . . |
B4 - E5 - D5 B4 - . | A#4 - . . F#4 - . .
""")
DROWSY = staff("""
D5 - A4 - . E5 F#5 - | . . . . E5 C#5 A4 - |
B4 - - - . . . . | . . . . F#4 - A4 - |
G4 - . . B4 - . E4 | F#4 - - . E4 - . . |
D4 - . . . F#4 A4 B4 | A#4 - . . F#4 - . .
""")
NIGHT_END = staff("""
G4 - B4 - . . . A4 | F#4 - - E4 D4 - . . |
. . E4 - G4 - B4 - | . A4 F#4 - B3 - . . |
. . D5 - B4 - A4 - | . E5 - . . C#5 - A4 |
B4 - . . . F#4 - . | . . . . . . . .
""")


def slow_waves(x, start, chords, energy, *, drifting=False):
    for i, c in enumerate(chords):
        t = (start + i) * 4
        x.note("pulse", "piano", t, c[0], 3.55, 0.49 * energy, -0.09)
        if i % 4 != 3 or drifting:
            x.note("harmony", "cello", max(0, t - 0.02), c[1], 3.45, 0.214 * energy, -0.304)
        if not drifting:
            x.phrase(
                "harmony",
                "concert",
                start + i,
                [(0.96, c[2], 1.52), (1.53, c[3], 1.29, 0.77), (2.79, c[1], 1.04, 0.82)],
                0.266 * energy,
                0.302,
            )
        else:
            x.chord("harmony", "tine", t + 1.54, " ".join(c[2:4]), 1.82, energy * 0.194, 0.33)
        if i in [0, 3, 6]:
            x.note("reply", "vibes", t + 2.54, c[4], 1.4, 0.165 * energy, 0.355)
    x.pads(start, chords, 0.109 * energy, indices=(1, 2, 3), pan=0.06)


def night(album):
    x = Arrangement(NIGHT, album)
    at = 4 if album else 0
    if album:
        x.section("dim", 0, 4)
        slow_waves(x, 0, SHADOW[:4], 0.911, drifting=True)
        x.answer(1, [(2, "D5", 0.87), (3, "A4", 1.54)], voice="vibes", strength=0.271)
        x.answer(3, [(2.5, "E5", 0.44), (3, "F#5", 0.78)], voice="vibes", strength=0.215)
    x.section("windowsill", at, 8)
    x.lead("vibes", at, DROWSY, 0.359, -0.109, gate=1.0)
    slow_waves(x, at, SHADOW, 0.997)
    x.section("sky", at + 8, 8)
    x.lead("tine", at + 8, NIGHT_LIGHT, 0.366, -0.19, gate=1.076)
    slow_waves(x, at + 8, REFLECTION, 0.877, drifting=True)
    x.lead(
        "flute",
        at + 8,
        staff("""
    D5 - - . . . . . | . . . . . A4 - . |
    G4 - - - . . . . | . . . . F#4 - - .
    """),
        0.151,
        0.328,
        bus="reply",
        gate=1.13,
    )
    x.section("hush", at + 16, 8)
    x.lead("piano", at + 16, DISTANT, 0.443, -0.07, gate=0.915)
    slow_waves(x, at + 16, SHADOW, 0.939)
    if album:
        x.section("main theme", 28, 8)
        x.quote(28, moon(), -1.26)
        x.section("moonset", 36, 4)
        slow_waves(x, 36, REFLECTION[:4], 0.848, drifting=True)
        x.lead("flute", 36, NIGHT_LIGHT[:4], 0.265, 0.11, gate=1.08)
        x.section("light out", 40, 8)
        slow_waves(x, 40, REFLECTION[:7], 0.837)
        x.lead("tine", 40, NIGHT_END, 0.342, -0.11)
        x.ending("F#3 B3 C#4 D4", low="B2", high="B4", tail="vibes")
    else:
        x.section("moon", 24, 8)
        slow_waves(x, 24, REFLECTION, 0.908)
        x.lead("vibes", 24, NIGHT_END, 0.285, -0.11)
        x.answer(31, [(2.51, "E5", 0.38), (3, "F#5", 1.0)], strength=0.122, side=0.348)
    return x.complete()


TRACKS = (daily, night)
