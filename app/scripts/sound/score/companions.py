"""Conversation cues: springy 3+3+2 in the cheerful song, space and long bows in the quiet one."""

from notation import Arrangement, Piece, harmony, staff
from themes import ARRIVE, HEART, PORCH, QUESTION, TURN

HOP = Piece("uplift", "小小跃迁", "Quantum Hop", "小さな跳躍", 96, "D major", 0.012, 0.81)
STAY = Piece("comfort", "留在这里", "Stay Here", "ここにいて", 68, "D major", 0.0, 1.17)

STEP = harmony("""
D2 A2 F#3 B3 E4 | A2 E3 A3 C#4 E4 | B2 F#3 A3 D4 F#4 | G2 D3 G3 B3 F#4 |
D2 A2 F#3 A3 D4 | E2 B2 G3 B3 E4 | G2 D3 F#3 B3 D4 | A2 E3 G3 C#4 A4
""")
MARCH = harmony("""
G2 D3 G3 B3 E4 | G#2 D3 F3 B3 E4 | A2 E3 F#3 B3 C#4 | F#2 C#3 A#3 C#4 E4 |
B2 F#3 B3 D4 E4 | E2 G#3 B3 D4 F#4 | A2 D3 G3 B3 E4 | A2 E3 G3 A3 C#4
""")
BOUNCE = staff("""
D5 . A4 E5 - F#5 . A5, | . E5 C#5 B4 A4 . . . |
. F#4 B4 . D5 B4 D5/E5 F#5 | G5 - . B4 . A4 G4 . |
F#4 A4 . D5 . E5 F#5 . | G5 . . F#5 E5 B4 - . |
B4 D5 . G5 . F#5 E5 D5 | C#5 - E5 . . A4 . C#5,
""")
CHASE = staff("""
. D5 B4 G4 . E4 G4 B4 | . D5 B4 G#4 . F4 G#4 B4 |
C#5 - . A4 . B4 C#5 E5 | F#5 - . . C#5 A#4 F#4 . |
B4 - . B4 D5 E5 F#5 . | . G#5 F#5 E5 . D5 B4 . |
. . A4 D5 - . E5 F#5 | E5 . C#5 . . A4 A4/B4 C#5
""")
JUMP = staff("""
. D4 . A3 . E4 F#4 - | . E4 C#4 . B3 A3 . . |
F#4 - A4 . B4 F#4 . . | G4 . D4 G4 . B4 - . |
. D4 A4 . F#4 D4 . A3 | B3 E4 . G4 . B4 G4 . |
D4 . G4 . B4 A4 B4 D5 | A4 - . . E4 - . .
""")
SUNNY = staff("""
B4 - . G4 B4 D5 . E5 | . F#5 E5 . C#5 A4 . . |
. F#4 A4 . C#5 F#5 E5 . | D5 . . F#4 . . B4 . |
G4 B4 . E5 . F#5 E5 D5 | A4 - F#4 . . A4 . F#5 |
B4 - . D5 E5 - . G5 | F#5 E5 . C#5 A4 - . .
""")
STEPS_OUT = staff("""
D5 B4 . G4 B4 . D5 . | D5 A#4 . G4 F4 . A#4 . |
A4 - D5 . . E5 F#5 A5 | B5 - . F#5 D5 . B4 . |
G4 . G4 B4 D5 . . E5 | F#5 E5 . C#5 B4 A4 - . |
. D5 . A4 . E5 F#5 - | . . . . . . . .
""")


def skip(x, start, chords, energy, *, air=False):
    for i, c in enumerate(chords):
        t = (start + i) * 4
        x.phrase(
            "pulse",
            "plucked",
            start + i,
            [(0, c[0], 0.64), (1.5, c[1], 0.62, 0.77), (3, c[0], 0.52, 0.85)],
            0.415 * energy,
            -0.155,
        )
        x.note("pulse", "pulse", t, c[0], 0.38, 0.205 * energy, 0.01)
        x.chord("harmony", "upright", t + 0.48, " ".join(c[2:]), 0.58, 0.29 * energy, 0.178, roll=0.018)
        if i % 4 != 3:
            x.chord("harmony", "upright", t + 2, " ".join(c[2:]), 0.602, 0.25 * energy, 0.206)
        if not air:
            x.phrase(
                "pulse",
                "cajon",
                start + i,
                [(0, 36, 0.18), (1, 38, 0.24, 0.71), (2.54, 36, 0.23, 0.83), (3, 38, 0.23, 0.872)],
                0.211 * energy,
                -0.18,
            )
            for h in (0, 1, 2, 3, 4, 5, 6, 7):
                if h == 7 and i % 4 == 3:
                    continue
                x.note(
                    "pulse",
                    "shaker",
                    t + h / 2,
                    42 + (h % 2) + 4 * (i % 2),
                    0.132,
                    (0.062 if h in (0, 3, 6) else 0.031) * energy,
                    0.388,
                )
        if i % 2:
            x.answer(
                start + i,
                [(1.5, c[3], 0.4), (2, c[4], 0.461, 0.8)],
                strength=0.222,
                side=0.348,
                voice="viola",
            )


def uplift(album):
    x = Arrangement(HOP, album)
    at = 4 if album else 0
    if album:
        x.section("count", 0, 4)
        x.lead("viola", 0, JUMP[:4], 0.388, 0.1)
        x.harmony("marimba", 0, STEP[:4], [(0, 0, 1), (1.5, 2, 0.96), (3, 3, 0.82)], 0.486, -0.13, hold=0.76)
        x.answer(3, [(2, "D5", 0.35), (2.5, "A4", 0.3), (3, "E5", 0.24), (3.49, "F#5", 0.28)], strength=0.22)
    x.section("tap", at, 8)
    skip(x, at, STEP, 1.0)
    x.lead("marimba", at, BOUNCE, 0.482, -0.105, gate=0.775)
    x.lead("tine", at, BOUNCE, 0.253, 0.089, transpose=-12, gate=0.71)
    for b in [1, 3, 5, 7]:
        x.answer(at + b, [(2.5, "D5", 0.268), (3, "A4", 0.354)], voice="spark", strength=0.085, side=0.42)
    x.section("jump", at + 8, 8)
    skip(x, at + 8, MARCH, 1.02)
    x.lead("upright", at + 8, CHASE, 0.555, -0.075, gate=0.82)
    x.lead("flute", at + 10, CHASE[2:6], 0.124, 0.262, bus="reply", gate=0.828, lag=0.021)
    x.harmony("harp", at + 8, MARCH, [(0.48, 2, 0.91), (2.51, 3, 0.76)], 0.219, -0.356)
    x.section("backwards", at + 16, 8)
    skip(x, at + 16, PORCH, 0.88, air=True)
    x.lead("clarinet", at + 16, SUNNY, 0.228, -0.121, transpose=-12, gate=0.96)
    x.lead("vibes", at + 16, SUNNY, 0.282, 0.252, gate=0.67)
    x.pads(at + 16, PORCH, 0.086, indices=(2, 3))
    x.section("land", at + 24, 8)
    skip(x, at + 24, STEP, 0.97)
    x.lead("marimba", at + 24, JUMP, 0.521, 0.121, gate=0.86)
    x.lead("upright", at + 24, BOUNCE, 0.453, -0.07, gate=0.922)
    if album:
        x.section("hopscotch", 36, 4)
        skip(x, 36, HEART[:4], 0.899, air=True)
        x.lead("tine", 36, QUESTION[:4], 0.436, -0.079)
        x.lead("glock", 36, QUESTION[:4], 0.089, 0.335, transpose=12, gate=0.43)
        x.section("bow", 40, 8)
        skip(x, 40, ARRIVE[:7], 1.03)
        x.lead("upright", 40, STEPS_OUT, 0.591, -0.13, gate=0.792)
        x.lead("viola", 40, STEPS_OUT, 0.23, 0.19, transpose=-12, bus="reply")
        x.ending("A3 D4 F#4 B4", tail="marimba")
        x.answer(47, [(1, "A5", 0.28), (1.5, "F#5", 0.31), (1.99, "D5", 1.05)], voice="spark", strength=0.144)
    return x.complete()


LAP = harmony("""
G2 D3 A3 B3 D4 | F#2 D3 A3 D4 E4 | E2 B2 G3 B3 D4 | B2 F#3 A3 C#4 D4 |
G2 D3 F#3 A3 B3 | A2 E3 A3 B3 D4 | F#2 C#3 F#3 A3 E4 | D2 A2 F#3 B3 E4
""")
ARMS = harmony("""
E2 B2 E3 G3 B3 | E2 B2 E3 G3 D4 | D2 A2 D3 F#3 E4 | D2 A2 D3 F#3 A3 |
G2 D3 G3 A3 D4 | G2 D3 G3 B3 E4 | A2 E3 A3 B3 D4 | A2 E3 G3 A3 C#4
""")
STILL = staff("""
. . D4 - A4 - B4 - | A4 - - - . . F#4 - |
G4 - - . . F#4 E4 - | D4 - - . . . . . |
. B3 D4 - G4 - A4 - | B4 - A4 - . E4 F#4 - |
A4 - - . . F#4 E4 - | D4 - - - . . . .
""")
BREATH = staff("""
E4 - B3 - - . . . | . . D4 - E4 F#4 G4 - |
F#4 - - - . . E4 - | D4 - A3 - - . . . |
. . B3 - D4 - . E4 | G4 - F#4 - E4 - D4 - |
. . . E4 A4 - B4 - | C#5 - - - . . A4 .
""")
SHOULDER = staff("""
. F#4 B4 - D5 - - . | . E5 C#5 - . A4 - . |
B4 - . A4 G4 - . . | . . F#4 - A4 - E4 . |
. G4 B4 - . D5 E5 - | D5 - . A#4 G4 - . . |
. F#4 A4 - . E4 - D4 | E4 - - . . . . .
""")
BESIDE = staff("""
. D4 G4 - B4 - . A4 | G4 - . F4 G4 - . D4, |
F#4 - - . . . A4 - | . B4 F#4 - D4 - . . |
. . E4 - G4 - B4 - | . . . C#5 B4 A4 - . |
F#4 - . A4 E4 - D4 - | . . . . . . . .
""")


def sway(x, start, chords, power, *, harp=False):
    x.bass("piano", start, chords, power * 0.432, length=3.76)
    x.harmony(
        "concert" if harp else "piano",
        start,
        chords,
        [(0.48, 1, 0.9), (1.04, 2, 0.845), (2.28, 3, 0.89), (3.43, 2, 0.617)],
        0.303 * power,
        0.241,
        hold=1.92,
    )
    for i, chord in enumerate(chords):
        if i in (1, 5):
            x.answer(
                start + i,
                [(1.5, chord[4], 1.21), (3, chord[3], 0.82, 0.77)],
                voice="tine",
                side=0.326,
                strength=0.194,
            )
        if i in (0, 2, 3, 4, 6, 7):
            x.note("harmony", "cello", (start + i) * 4 + 0.026, chord[1], 3.89, 0.239 * power, -0.235)


def comfort(album):
    x = Arrangement(STAY, album)
    at = 4 if album else 0
    if album:
        x.section("chair", 0, 4)
        x.lead("concert", 0, STILL[:4], 0.418, 0.126)
        x.pads(0, LAP[:4], 0.091, indices=(2, 3))
        x.bass("piano", 0, LAP[:4], 0.324)
    x.section("beside", at, 8)
    sway(x, at, LAP, 0.948, harp=True)
    x.lead("piano", at, STILL, 0.552, -0.136, gate=1.038)
    x.section("listen", at + 8, 8)
    sway(x, at + 8, ARMS, 0.998)
    x.lead("cello", at + 8, BREATH, 0.323, 0.082, gate=1.09)
    x.lead("tine", at + 8, BREATH, 0.291, -0.164, gate=0.954)
    x.answer(at + 11, [(2.31, "E5", 0.42), (2.98, "F#5", 0.98)], strength=0.122, voice="vibes")
    x.section("answer", at + 16, 8)
    sway(x, at + 16, TURN, 0.933, harp=True)
    x.lead("piano", at + 16, SHOULDER, 0.505, -0.106, gate=0.973)
    x.pads(at + 16, TURN, 0.16, "strings", (3,), 0.318)
    x.section("lean", at + 24, 8)
    sway(x, at + 24, LAP, 0.891)
    x.lead("clarinet", at + 24, STILL, 0.299, -0.093, gate=1.041)
    x.lead("concert", at + 24, STILL, 0.189, 0.198, transpose=12, gate=1.23, bus="reply")
    if album:
        x.section("sleeve", 36, 4)
        x.lead("vibes", 36, QUESTION[:4], 0.248, 0.179, gate=1.025)
        sway(x, 36, HEART[:4], 0.862)
        x.section("stay", 40, 8)
        x.lead("piano", 40, BESIDE, 0.517, -0.12)
        x.lead("strings", 40, BESIDE, 0.175, 0.252, gate=1.15)
        sway(x, 40, ARRIVE[:7], 0.895, harp=True)
        x.ending("A2 F#3 A3 E4", high="D4", tail="piano")
    else:
        x.answer(31, [(2.5, "D4", 0.41), (3, "A3", 0.73)], strength=0.189, voice="concert", side=0.34)
    return x.complete()


TRACKS = (uplift, comfort)
