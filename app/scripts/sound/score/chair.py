"""The Chair by the Window. What starts as a question ends in two voices."""

from notation import Arrangement, Piece, harmony, staff

CHAIR = Piece(
    "window", "窗边第二把椅子", "A Second Chair", "窓辺に椅子をもう一つ", 82, "A major", 0.009, 1.28
)

# Plenty of common tones. The borrowed minor iv is saved for the final answer.
SILL = harmony("""
D2 A2 F#3 C#4 E4 | E2 B2 G#3 B3 E4 | C#2 G#2 E3 B3 E4 | F#2 C#3 A3 B3 E4 |
B1 F#2 A3 C#4 D4 | E2 B2 G#3 D4 F#4 | A2 E3 G#3 B3 C#4 | A2 E3 A3 B3 C#4
""")
PATH = harmony("""
D2 A2 F#3 A3 C#4 | E2 G#2 B3 C#4 E4 | C#2 G#2 E3 B3 E4 | F#2 C#3 A3 C#4 E4 |
B1 F#2 A3 C#4 D4 | C#2 G#2 B3 D#4 F4 | F#2 C#3 A3 C#4 E4 | E2 B2 G#3 B3 D4
""")
TURN = harmony("""
F#2 C#3 A3 C#4 G#4 | E2 B2 G#3 B3 E4 | D2 A2 F#3 A3 E4 | C#2 A2 E3 B3 E4 |
B1 F#2 A3 C#4 D4 | C#2 G#2 E3 B3 E4 | D2 A2 F#3 A3 C#4 | E2 B2 A3 B3 E4
""")
SHADOW = harmony("""
D2 A2 F#3 B3 E4 | F2 A2 D3 A3 E4 | E2 A2 C#3 A3 C#4 | F#2 C#3 A3 C#4 E4 |
B1 F#2 A3 C#4 D4 | E2 B2 A3 C#4 E4 | E2 B2 G#3 B3 D4 | A2 E3 G#3 B3 C#4
""")

ALONE = staff("""
. . . . E5 - C#5 B4 | A4 - - - . B4 C#5 - |
. . E5 . B4 - C#5 - | . . . . . . A4, B4
""")
QUESTION = staff("""
C#5 - - . . A4 . E5 | B4 - - - . . G#4 B4 |
C#5 - E5 - - B4 A4 - | . . . E4, F#4 - G#4 A4 |
F#4 - - A4 . C#5 D5 - | . B4 C#5 B4 G#4 - F#4 E4 |
A4 - - - . . B4 C#5 | E5 - - . . . E4, A4
""")
REPEAT = staff("""
F#4 - A4 . E5 - D5 C#5 | B4 - . C#5 G#4 - . E4, |
. E4 G#4 B4 C#5 - E5 - | F#5 - - E5 C#5 - . . |
. A4 B4 C#5 D5 - C#5 B4 | G#4 - C#5 - . G#4 C#5 D#5 |
E5 - C#5 - A4 - . G#4 | B4 - - . . E4 A4 B4,
""")
CURRENT = staff("""
C#5 - - - A4 B4 C#5 E5 | G#5 - - . F#5 - E5 B4 |
D5 - C#5 B4 A4 - F#4 - | . G#4 A4 - B4 - - . |
F#4 - A4 B4 D5 - . E5 | C#5 - B4 A4 . . E4 G#4 |
A4 - E5 D5 F#5 - A5, - | G#5 - F#5 E5 - . B4 C#5
""")
ANSWER = staff("""
A5 - - . . F#5 E5 C#5 | G#5 - E5 - . . C#5 B4 |
E5 - - C#5 . G#4 A4 B4 | C#5 - E5 - - . . C#5 |
D5 - C#5 A4 F#4 - . A4 | B4 - E5 - G#5 F#5 E5 - |
C#5 - - - . E5 B4 C#5 | A4 - - - . . E4 A4
""")
UNDER = staff("""
F#4 - - . . . E4 - | C#4 - - B3 . . E4 - |
G#4 - - - . E4 . . | A4 - - . B4 - A4 - |
F#4 - . D4 E4 - . F#4 | G#4 - . B4 . D4 . E4 |
A4 - G#4 F#4 E4 - . . | C#4 - - - . . . .
""")
EMPTY = staff("""
. . . . . A4 B4 C#5 | . . D5 C#5 B4 - A4 - |
. E5 C#5 B4 . . E4 A4 | C#5 - - - . . . . |
. . . C#5 D5 - F#5 - | E5 - - - . B4 C#5 - |
D5 - - C#5 B4 - G#4 . | . . . . . . E4 A4
""")


def ripples(x, bar, changes, weight, *, open_up=False):
    for i, (root, fifth, third, color, top) in enumerate(changes):
        t = (i + bar) * 4
        # Leave a pocket after the turn of each phrase, like a pedal change.
        length = 2.91 if i % 2 == 0 else 3.42
        x.note("pulse", "piano", t + 0.006, root, length, 0.413 * weight, -0.18)
        x.note("harmony", "piano", t + 0.494, fifth, 2.28, 0.275 * weight, -0.24)
        x.note("harmony", "piano", t + 1.01, third, 1.64, 0.268 * weight, -0.12)
        if i % 4 != 3:
            x.note("harmony", "concert", t + 1.54, color, 1.89, 0.223 * weight, 0.32)
            x.note("harmony", "piano", t + 2.04, top, 1.22, 0.239 * weight, 0.043)
            x.note("harmony", "piano", t + 2.54, third, 0.91, 0.207 * weight, -0.16)
        else:
            x.chord("harmony", "piano", t + 2.02, f"{color} {top}", 1.62, 0.225 * weight, 0.017, roll=0.083)
        if open_up:
            x.note("pulse", "cello", t + 0.015, third, 3.77, 0.151 * weight, -0.37)
            x.note("harmony", "harp", t + 3.03, fifth, 0.899, 0.215 * weight, 0.293)
            x.note("harmony", "harp", t + 3.52, color, 0.655, 0.179 * weight, 0.251)
            if i in (1, 4):
                x.chord("harmony", "concert", t + 0.013, f"{third} {top}", 3.186, 0.203 * weight, 0.35)


def window(album):
    x = Arrangement(CHAIR, album)
    a = 4 if album else 0
    if album:
        x.section("one chair", 0, 4)
        x.lead("piano", 0, ALONE, 0.523, 0.048, gate=0.965)
        x.chord("harmony", "piano", 0.12, "A2 E3 B3 C#4", 3.54, 0.31, -0.23, roll=0.086)
        x.chord("harmony", "piano", 4.09, "G#2 E3 B3", 3.87, 0.288, -0.21, roll=0.061)
        x.note("pulse", "piano", 8.07, "F#2", 3.66, 0.41, -0.18)
        x.answer(2, [(1.53, "C#4", 1.89), (2.48, "A4", 1.32)], voice="concert", strength=0.24)
    x.section("where we stopped", a, 8)
    ripples(x, a, SILL, 0.93)
    x.lead("piano", a, QUESTION, 0.614, -0.061, accents=(0.94, 0.89, 1, 0.926), gate=0.964, lag=0.016)
    x.answer(a + 1, [(2.22, "A5", 1.31), (3.02, "G#5", 1.23)], voice="spark", strength=0.102, side=0.28)
    x.answer(a + 3, [(0, "E5", 1.16), (0.53, "C#5", 1.31)], voice="concert", strength=0.259, side=0.22)
    x.answer(a + 7, [(1.24, "B4", 0.7), (2.02, "C#5", 1.24)], voice="concert", strength=0.284, side=0.21)
    x.section("a place for you", a + 8, 8)
    ripples(x, a + 8, PATH, 0.94)
    x.lead("flute", a + 8, REPEAT, 0.315, 0.171, accents=(0.90, 0.86, 0.98, 0.93), gate=0.91, lag=0.032)
    x.lead("piano", a + 8, REPEAT[0:4], 0.412, -0.17, transpose=-12, gate=0.884)
    x.pads(a + 8, PATH, 0.092, indices=(2, 3), pan=-0.153)
    x.answer(
        a + 13,
        [(1.5, "C#5", 0.64), (2.51, "G#5", 0.55), (3.0, "C#5", 0.88)],
        voice="piano",
        side=-0.14,
        strength=0.394,
    )
    x.section("the long way round", a + 16, 8)
    ripples(x, a + 16, TURN, 1, open_up=True)
    x.pads(a + 16, TURN, 0.11, voice="strings", indices=(2, 3), pan=-0.22)
    x.lead(
        "piano",
        a + 16,
        CURRENT,
        0.608,
        0.071,
        gate=0.953,
        lag=0.023,
        accents=(1, 0.97, 1, 0.94, 0.89, 0.85, 0.93, 1),
    )
    x.lead(
        "concert",
        a + 20,
        CURRENT[4:8],
        0.226,
        0.214,
        transpose=-12,
        lag=0.196,
        bus="reply",
        accents=(0.85, 0.73, 0.86, 0.76),
    )
    b = a + 24
    if album:
        x.section("the shadow on the wall", b, 8)
        ripples(x, b, SHADOW, 0.797)
        x.lead("piano", b, EMPTY, 0.488, 0.083, gate=0.923)
        x.lead("cello", b, EMPTY[:4], 0.194, -0.321, transpose=-12, gate=0.957, lag=0.059, bus="reply")
        x.answer(b + 7, [(1.06, "E5", 1.82), (1.84, "A5", 1.24)], side=0.391, strength=0.119)
        b += 8
    x.section("two chairs", b, 8)
    ripples(x, b, SILL, 0.97, open_up=True)
    x.lead("piano", b, ANSWER, 0.61, -0.067, gate=0.962, lag=0.012)
    x.lead("strings", b, UNDER, 0.213, 0.216, bus="reply", gate=0.985, lag=0.032)
    x.lead("harp", b, ANSWER[:4], 0.163, 0.387, transpose=-12, gate=0.82, bus="reply")
    if album:
        x.section("your coat", 44, 4)
        ripples(x, 44, SHADOW[:2], 0.68)
        x.lead("piano", 44, QUESTION[:2], 0.497, -0.023, gate=0.98)
        x.chord("harmony", "piano", 184.03, "E2 B2 G#3 D4", 3.49, 0.287, -0.142, roll=0.057)
        x.phrase(
            "melody",
            "piano",
            46,
            [(0, "E5", 1.15), (1.56, "D5", 0.42), (2.02, "B4", 0.84), (3.04, "C#5", 1.07)],
            0.451,
            0.062,
        )
        x.ending("E3 A3 B3 C#4", low="A2", high="A4", tail="piano")
        x.answer(47, [(1.02, "E5", 1.817), (2.11, "A5", 1.43)], voice="concert", side=0.23, strength=0.211)
    return x.complete()
