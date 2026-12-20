"""Two time-of-day variations written for the light and the window of the same room."""

from notation import Arrangement, Piece, harmony, staff
from themes import ARRIVE, HEART, PORCH, QUESTION

DAWN = Piece("morning", "窗台来信", "Letters at Dawn", "窓辺の手紙", 88, "G major", 0.027, 0.96)
DUSK = Piece("evening", "末班电车", "Last Tram Home", "終電の帰り道", 72, "B minor", 0.042, 1.22)

BIRCH = harmony("""
G2 D3 G3 B3 A4 | F#2 D3 A3 D4 E4 | E2 B2 E3 G3 D4 | D2 B2 D3 F#3 A3 |
C3 G3 B3 D4 E4 | B2 G3 B3 D4 F#4 | A2 E3 A3 C4 G4 | D2 A2 D3 F#3 C4
""")
PAGES = harmony("""
C3 G3 B3 D4 E4 | D3 A3 C4 D4 F#4 | B2 F#3 A3 D4 G4 | E2 B2 D3 G3 A3 |
A2 E3 G3 C4 B4 | B2 F#3 A3 D4 F#4 | C3 G3 A3 B3 E4 | D3 A3 C4 D4 F#4
""")
FOLDS = harmony("""
E2 B2 G3 B3 D4 | B2 D3 F#3 A3 D4 | C3 G3 C4 D4 E4 | B2 D3 G3 B3 D4 |
A2 E3 G3 C4 E4 | C3 G3 C4 D#4 G4 | G2 D3 G3 B3 A4 | D2 A2 D3 F#3 C4
""")
OPEN = staff("""
. D4 G4 . A4 B4 - D5, | A4 - . F#4 D4 - . . |
E4 G4 . B4 - . A4 G4 | F#4 - D4 - . D4 E4 F#4 |
G4 - . D5 E5 D5 . B4 | D5 - - . . B4 G4 . |
A4 C5 . B4 G4 - E4 - | . F#4 A4 D5, - - . .
""")
BIRD = staff("""
. . . . . . E5 D5 | . . D5 - A4 . E5 F#5 |
. . B4 - . . . . | . F#5 E5 D5 . . . . |
. E5 D5 . . . . . | . . . D5 F#5 - . . |
C5 - . . . G4 E5 D5 | . A4 - . D5 - - .
""")
ROOM = staff("""
E5 - . G4 C5 - D5 E5 | F#5 E5 D5 . A4 - . D5, |
B4 - . A4 G4 D4 - . | E4 . G4 A4 B4 - . . |
C5 - . E4 G4 - A4 B4 | A4 . D5 - F#4 - . . |
. B4 D5 E5 . D5 B4 G4 | A4 - - . F#4 - . .
""")
WHITE = staff("""
G4 - E4 - . B4 D5 - | F#4 - . . D4 - . . |
. G4 C5 - D5 - E5 D5 | B4 - - - . . . . |
C5 E5 B4 - A4 . . . | . G4 D#4 G4 C5 - . . |
B4 - . G4 D4 - - . | F#4 A4 - D5 . . A4 D5
""")


def rise(x, start, chords, power, *, no_bass=False):
    if not no_bass:
        x.bass("plucked", start, chords, 0.456 * power, length=1.32)
    else:
        x.bass("piano", start, chords, 0.421 * power)
    for i, c in enumerate(chords):
        t = (start + i) * 4
        x.phrase(
            "harmony",
            "harp",
            start + i,
            [
                (0.04, c[1], 1.68),
                (0.52, c[2], 1.33, 0.84),
                (1.47, c[3], 1.46, 0.8),
                (2.49, c[2], 0.87, 0.758),
                (3.47, c[3], 0.59, 0.6),
            ],
            0.345 * power,
            0.296,
        )
        if not no_bass:
            x.chord("harmony", "upright", t + 2, " ".join(c[2:]), 1.62, 0.229 * power, -0.279, roll=0.04)
            if i % 4 != 3:
                x.note("pulse", "viola", t + 3.52, c[2], 0.38, 0.256 * power, -0.123)
        if i in (2, 5) and not no_bass:
            x.answer(
                start + i,
                [(1.5, "G5", 0.38), (2.06, "D5", 0.71, 0.86)],
                voice="glock",
                strength=0.052,
                side=-0.376,
            )


def morning(album):
    x = Arrangement(DAWN, album)
    at = 4 if album else 0
    if album:
        x.section("first light", 0, 4)
        rise(x, 0, BIRCH[:4], 0.766, no_bass=True)
        x.lead("flute", 0, BIRD[:4], 0.268, -0.21, gate=0.952)
    x.section("open the window", at, 8)
    rise(x, at, BIRCH, 0.994)
    x.lead("upright", at, OPEN, 0.515, -0.074)
    x.lead("flute", at, BIRD, 0.173, -0.24, gate=0.964, bus="reply")
    x.section("read", at + 8, 8)
    rise(x, at + 8, PAGES, 0.914)
    x.lead("flute", at + 8, ROOM, 0.292, -0.033, gate=0.976)
    x.lead("marimba", at + 8, ROOM, 0.238, -0.12, transpose=-12, gate=0.554, bus="reply")
    x.pads(at + 8, PAGES, 0.136, "strings", (3,), 0.325)
    x.section("fold", at + 16, 8)
    rise(x, at + 16, FOLDS, 0.969, no_bass=True)
    x.lead("piano", at + 16, WHITE, 0.55, -0.071)
    x.answer(
        at + 23,
        [(0, "D5", 0.33), (1, "A4", 0.38), (2.5, "E5", 0.33), (3, "F#5", 0.65)],
        voice="concert",
        strength=0.279,
    )
    x.section("birdsong", at + 24, 8)
    rise(x, at + 24, BIRCH, 0.95)
    x.lead("concert", at + 24, OPEN, 0.571, -0.072)
    x.lead("flute", at + 24, BIRD, 0.201, 0.149, bus="reply")
    if album:
        x.section("word by word", 36, 4)
        rise(x, 36, PAGES[:4], 0.882)
        x.lead("piano", 36, QUESTION[:4], 0.479, -0.174, transpose=5)
        x.section("reply", 40, 8)
        rise(x, 40, BIRCH[:6], 0.92, no_bass=True)
        x.lead("piano", 40, OPEN[:6], 0.548, -0.112)
        x.chord("harmony", "piano", 184, "D3 A3 C4 F#4", 3.61, 0.359, -0.189)
        x.answer(
            46,
            [(0.5, "G4", 0.47), (1, "D4", 0.82), (2.5, "A4", 0.44), (3, "B4", 0.83)],
            voice="flute",
            strength=0.219,
        )
        x.ending("D3 G3 B3 A4", low="G2", high="G4")
    return x.complete()


RAIL = harmony("""
B2 F#3 A3 C#4 D4 | E2 B2 D3 F#3 G#3 | G2 D3 F#3 B3 D4 | D2 A2 C#3 F#3 E4 |
B2 F#3 A3 D4 E4 | E2 B2 D3 G#3 C#4 | G2 D3 A3 B3 D4 | F#2 C#3 E3 A#3 C#4
""")
TRACK = harmony("""
D2 A2 F#3 A3 E4 | A2 E3 G3 B3 C#4 | G2 D3 F#3 A3 B3 | F#2 C#3 E3 A3 C#4 |
E2 B2 G3 D4 F#4 | B2 F#3 A3 D4 E4 | G2 D3 B3 D4 F#4 | A2 E3 G3 B3 E4
""")
LATE = staff("""
. F#4 B4 - C#5 - . A4 | . G#4 B4 - . . . E4, |
G4 - B4 - A4 - . F#4 | E4 - D4 - - - . . |
. F#4 D5 - . B4 F#4 - | E4 G#4 B4 - . . F#4 - |
G4 - . A4 B4 - A4 - | A#4 - - . F#4 . . .
""")
NEON = staff("""
D5 - . A4 . . E5 F#5 | . . E5 - C#5 - B4 . |
. D5 B4 A4 G4 - F#4 - | . . . . A4 - . . |
. G4 B4 - D5 - E5 B4 | F#4 - . D5 A4 - . . |
G4 . A4 B4 . D5 E5 F#5 | E5 - C#5 A4 . . . .
""")
WAIT = staff("""
. . B3 - . D4 A4 - | G#4 - . E4 . . . . |
F#4 - G4 - . A4 B4 - | A4 - - . F#4 . . . |
B3 - - A3 . D4 E4 - | G#4 - . F#4 E4 - . . |
D4 - F#4 . B4 - . . | A#4 . F#4 - C#4 - - .
""")
FAREWELL = staff("""
D5 . A4 - G4 - F#4 - | . F4 G4 A#4 D5 - . . |
. A4 F#4 - E4 - D4 . | . . B3 D4 F#4 A4 - . |
. . G4 - B4 - D5 - | C#5 - - E5 . . A4 - |
F#4 - E4 - D4 - - . | . . . . . . . .
""")


def passing(x, bar, chords, gain, *, pulse=True):
    x.bass("tine", bar, chords, 0.46 * gain)
    for i, c in enumerate(chords):
        t = (bar + i) * 4
        for offset, keys in [(0.5, c[2:4]), (2.46, c[3:5])]:
            x.chord("harmony", "upright", t + offset, " ".join(keys), 0.93, 0.307 * gain, -0.186, roll=0.033)
        if i % 2 == 0:
            x.answer(
                bar + i,
                [(3, c[4], 0.873), (3.52, c[3], 0.621, 0.65)],
                voice="concert",
                strength=0.205,
                side=0.35,
            )
        if pulse:
            x.phrase("pulse", "pulse", bar + i, [(0, c[0], 0.26), (2, c[0], 0.19, 0.72)], 0.161 * gain, -0.05)
            x.phrase(
                "pulse",
                "cajon",
                bar + i,
                [(1, 37, 0.173), (1.29, 39, 0.111, 0.413), (3, 38, 0.181, 0.91)],
                0.111 * gain,
                0.31,
            )
            for h in (0, 3, 4, 7):
                x.note(
                    "pulse", "shaker", t + h / 2, 42 + h % 2, 0.15, (0.043 if h % 2 else 0.026) * gain, -0.315
                )
        x.note("harmony", "ribbon", t, c[2], 3.89, 0.126 * gain, 0.33)


def evening(album):
    x = Arrangement(DUSK, album)
    at = 4 if album else 0
    if album:
        x.section("station", 0, 4)
        passing(x, 0, RAIL[:4], 0.871, pulse=False)
        x.lead("vibes", 0, WAIT[:4], 0.193, -0.117, transpose=12)
        x.answer(3, [(1.54, "D5", 0.333), (2, "A4", 0.483)], strength=0.17, side=0.37)
    x.section("tram", at, 8)
    passing(x, at, RAIL, 1.0)
    x.lead("tine", at, LATE, 0.414, 0.089, gate=0.928)
    x.lead("concert", at, LATE, 0.179, -0.148, gate=0.644, bus="reply")
    x.section("lights", at + 8, 8)
    passing(x, at + 8, TRACK, 0.962)
    x.lead("piano", at + 8, NEON, 0.535, -0.078)
    x.pads(at + 8, TRACK, 0.171, "strings", (3,), 0.271)
    x.section("empty seat", at + 16, 8)
    passing(x, at + 16, RAIL, 0.837, pulse=False)
    x.lead("clarinet", at + 16, WAIT, 0.32, 0.137, gate=1.039)
    x.lead("vibes", at + 16, WAIT, 0.202, -0.275, transpose=12, gate=0.94, bus="reply")
    x.section("bridge", at + 24, 8)
    passing(x, at + 24, PORCH, 0.962)
    x.lead("piano", at + 24, NEON, 0.517, -0.113)
    x.lead("tine", at + 24, QUESTION[:4], 0.183, 0.328, transpose=-12, gate=0.849, bus="reply")
    if album:
        x.section("last stop", 36, 4)
        passing(x, 36, HEART[:4], 0.877)
        x.lead("tine", 36, QUESTION[:4], 0.362, 0.073)
        x.section("walk home", 40, 8)
        passing(x, 40, ARRIVE[:7], 0.969, pulse=False)
        x.lead("upright", 40, FAREWELL, 0.535, -0.114)
        x.lead("cello", 40, FAREWELL, 0.163, 0.277, transpose=-12, gate=1.096, bus="reply")
        x.ending("F#3 A3 B3 E4", low="D2", tail="vibes")
    else:
        x.answer(31, [(2.5, "E5", 0.3), (3, "F#5", 0.92)], strength=0.135, side=0.35)
    return x.complete()


TRACKS = (morning, evening)
