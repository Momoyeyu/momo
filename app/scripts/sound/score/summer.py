"""Borrowed Summer. Finger-picked folk strings, harmonica and a bicycle-like offbeat."""

from notation import Arrangement, Piece, harmony, staff

SUMMER = Piece("summer", "借来的夏天", "Borrowed Summer", "借りものの夏", 102, "C major", 0.035, 1.06)

PORCH = harmony("""
C3 G3 B3 E4 G4 | B2 G3 C4 D4 G4 | A2 E3 B3 C4 E4 | G2 D3 B3 D4 E4 |
F2 C3 A3 C4 E4 | E2 C3 G3 B3 E4 | D3 A3 C4 E4 F4 | G2 D3 A3 C4 D4
""")
HILL = harmony("""
F2 C3 A3 E4 G4 | G2 D3 B3 D4 F4 | E2 B2 G3 D4 E4 | A2 E3 G3 B3 C4 |
D3 A3 C4 E4 F4 | E2 B2 G#3 D4 F4 | A2 E3 G3 B3 E4 | G2 D3 A3 C4 D4
""")
SUNDIAL = harmony("""
A2 E3 C4 E4 B4 | G2 D3 B3 D4 G4 | F2 C3 A3 C4 G4 | E2 C3 G3 C4 E4 |
D3 A3 C4 E4 F4 | E2 B2 G3 D4 E4 | F2 C3 A3 C4 E4 | G2 D3 G3 B3 D4
""")
PIER = harmony("""
F2 C3 A3 D4 E4 | F2 C3 G#3 C4 D4 | E2 B2 G3 C4 E4 | A2 E3 C4 E4 G4 |
D3 A3 C4 E4 F4 | G2 D3 B3 D4 G4 | C3 G3 A3 D4 E4 | C3 G3 C4 E4 G4
""")
SPOKES = staff("""
E5 - D5 E5 . . G5 - | . D5 - . C5 B4 G4 . |
. C5 E5 - . B4 G4 E4 | D4 - . . . . D4 E4 |
A4 - . C5 - G4 . A4 | G4 E4 C4 . . . E4 G4 |
F4 - A4 - E5 - . D5 | . . G4 C5 D5 - . .
""")
PAGE = staff("""
C5 - A4 . . C5 D5 E5 | . B4 - G4 F4 . . D4 |
G4 - B4 E5 - . D5 . | C5 . . E5 B4 G4 . A4 |
F4 - . E4 D4 . . F4 | G#4 - B4 . D5 - E5 F5 |
E5 - - . C5 . A4 - | . G4 . . . . E4 G4
""")
DOWN = staff("""
A4 - - E5 - . D5 C5 | B4 - D5 . . G4 B4 D5 |
C5 - . . A4 G4 . E4 | G4 - E4 D4 E4 - . . |
. A4 D5 - . C5 F5 - | E5 . D5 . . B4 E4 . |
A4 - C5 . D5 - E5 G5 | D5 - - - . B4 C5 D5
""")
HOME = staff("""
E5 - D5 E5 . G5 C6 - | . B5 - . . G5 . D5 |
E5 - - . C5 B4 C5 E5 | G5 - . E5 . D5 . B4 |
A4 . G4 A4 C5 - E5 G5 | E5 - . . B4 . C5 E5 |
D5 - C5 A4 F4 . . E4 | G4 . C5 - D5 - . D5,
""")
SALT = staff("""
. . A4 B4 C5 - . E5 | D5 - C5 . . G#4 . F4 |
G4 - - . C5 - G4 . | . E4 A4 C5 E5 G5 . E5, |
D5 - E5 . A4 . . F4 | G4 - D4 . . . B4 - |
C5 - - . . . . . | . . G4 . . . . .
""")


def strings(x, bar, chords, touch, *, rhythm=False):
    for k, (low, fifth, a, b, high) in enumerate(chords):
        t = 4 * (bar + k)
        x.note("pulse", "folk", t, low, 1.13, 0.32 * touch, -0.17)
        x.note("harmony", "folk", t + 0.51, fifth, 0.818, 0.215 * touch, -0.24)
        x.chord("harmony", "folk", t + 1.013, f"{a} {b} {high}", 0.391, 0.159 * touch, -0.20, roll=0.027)
        if rhythm:
            x.note("pulse", "bass", t + 0.021, low, 1.34, 0.31 * touch, 0.034)
            if k % 4 != 3:
                x.note("pulse", "bass", t + 2.01, fifth, 0.855, 0.27 * touch, 0.028)
            for beat in (0.494, 1, 2.479, 3):
                x.note(
                    "pulse",
                    "shaker",
                    t + beat,
                    45 if beat % 1 else 44,
                    0.11,
                    (0.043 if beat % 1 else 0.072) * touch,
                    0.388,
                )
            if k != 7:
                x.note("pulse", "cajon", t + 1.046, 37, 0.209, 0.099 * touch, -0.107)
                x.note("pulse", "cajon", t + 3.036, 38, 0.176, 0.113 * touch, -0.123)
        if k == 7:
            x.chord("harmony", "folk", t + 2.035, f"{fifth} {a} {b}", 1.64, 0.29 * touch, -0.086, roll=0.024)
        else:
            x.note("harmony", "folk", t + 1.523, a, 0.69, 0.235 * touch, -0.172)
            x.note("pulse", "folk", t + 2.015, fifth, 0.987, 0.30 * touch, -0.136)
            if k % 2:
                x.chord(
                    "harmony", "folk", t + 2.524, f"{high} {b} {a}", 0.774, 0.149 * touch, -0.15, roll=0.027
                )
                x.note("harmony", "folk", t + 3.503, fifth, 0.544, 0.183 * touch, -0.179)
            else:
                x.note("harmony", "folk", t + 2.507, b, 0.876, 0.264 * touch, -0.085)
                x.note("harmony", "folk", t + 3.031, high, 0.717, 0.254 * touch, -0.105)
                x.note("harmony", "folk", t + 3.482, a, 0.636, 0.18 * touch, -0.213)


def summer(album):
    x = Arrangement(SUMMER, album)
    a = 4 if album else 0
    if album:
        x.section("bicycle stand", 0, 4)
        strings(x, 0, PORCH[:4], 0.941)
        x.answer(1, [(0, "G4", 1.47), (1.49, "D5", 0.91), (2.97, "B4", 0.61)], voice="vibes", strength=0.27)
        x.answer(
            3, [(1.49, "D5", 0.92), (2.47, "G4", 0.48), (3.03, "C5", 0.59)], voice="harmonica", strength=0.21
        )
    x.section("an invitation", a, 8)
    strings(x, a, PORCH, 0.943)
    x.lead("harmonica", a, SPOKES[:4], 0.268, 0.123, gate=0.931, lag=0.025, accents=(1, 0.91, 0.962, 0.82))
    x.lead("piano", a + 4, SPOKES[4:], 0.548, 0.071, gate=0.903, lag=0.02)
    x.answer(a + 3, [(1.51, "G4", 0.73), (2.49, "C5", 0.37)], voice="piano", side=0.317, strength=0.384)
    x.answer(a + 7, [(1.1, "B4", 0.43), (1.60, "C5", 0.65), (2.09, "D5", 1.24)], voice="tine", strength=0.198)
    x.section("two wheels", a + 8, 8)
    strings(x, a + 8, HILL, 0.938, rhythm=True)
    x.lead("piano", a + 8, PAGE, 0.551, 0.065, gate=0.881)
    x.lead("viola", a + 8, PAGE[:4], 0.184, -0.357, transpose=-12, bus="reply", gate=0.76, lag=0.034)
    x.answer(
        a + 14,
        [(1.32, "E4", 1.01), (2.43, "G4", 0.54), (3.01, "A4", 0.79)],
        voice="harmonica",
        strength=0.227,
    )
    x.pads(a + 12, HILL[4:], 0.062, indices=(2, 3))
    x.section("down the other side", a + 16, 8)
    strings(x, a + 16, SUNDIAL, 0.872)
    x.lead("marimba", a + 16, DOWN, 0.39, 0.217, gate=0.76)
    x.lead("upright", a + 16, DOWN, 0.325, -0.123, transpose=-12, lag=0.032, gate=0.94)
    x.pads(a + 16, SUNDIAL, 0.109, voice="strings", indices=(2, 3), pan=-0.272)
    x.answer(
        a + 19, [(1.5, "D5", 1.09), (2.51, "C5", 0.94), (3.46, "G4", 0.67)], voice="flute", strength=0.21
    )
    b = a + 24
    if album:
        x.section("salt on the rail", b, 8)
        x.lead("harmonica", b, SALT, 0.249, 0.139, gate=0.927, lag=0.056, accents=(0.86, 0.95, 0.94, 0.854))
        x.harmony("concert", b, PIER, [(0, 1, 1), (1, 2, 0.87), (2.5, 3, 0.782)], 0.262, -0.292, hold=2.38)
        x.bass("piano", b, PIER, 0.402, length=3.37)
        x.pads(b + 4, PIER[4:], 0.109, indices=(2, 3))
        x.answer(
            b + 7,
            [(1.067, "C5", 0.706), (2.52, "D5", 0.66), (3.05, "B4", 0.91)],
            voice="piano",
            strength=0.411,
        )
        b += 8
    x.section("ride home", b, 8)
    strings(x, b, PORCH, 0.994, rhythm=True)
    x.lead("piano", b, HOME, 0.57, 0.069, gate=0.927)
    x.lead("flute", b + 4, HOME[4:], 0.167, -0.205, gate=0.868, bus="reply", lag=0.048)
    x.pads(b, PORCH, 0.075, voice="strings", indices=(2, 3), pan=-0.311)
    if album:
        x.section("footprints", 44, 4)
        strings(x, 44, PIER[4:7], 0.84)
        x.lead("harmonica", 44, SALT[4:6], 0.297, 0.123, gate=0.78, lag=0.04)
        x.phrase(
            "melody",
            "piano",
            46,
            [(0, "C5", 0.96), (1, "E5", 0.51), (2, "D5", 0.45), (3, "G4", 0.97)],
            0.45,
            0.055,
        )
        x.ending("G3 C4 E4 A4", piano="folk", low="C3", high="C5", tail="harmonica")
        x.answer(47, [(1.05, "G5", 0.92), (2.2, "E5", 1.23)], voice="concert", strength=0.201)
    return x.complete()
