"""The title and the first meeting share a tempo so a player can cross between them."""

from motif import afternoon
from notation import Arrangement, Piece, harmony, staff
from themes import ARRIVE, HEART, PICKUP, PORCH, QUESTION, SIGH, TURN

TITLE = Piece("title", "待机心跳", "Standby Heart", "待機の鼓動", 76, "D major", 0.0, 1.0)
CONNECT = Piece("connection", "初次连接", "First Connection", "初めての接続", 76, "D major", 0.0, 1.06)

LIFT = staff("""
. B4 D5 - . F#5 E5 - | C#5 - B4 C#5 E5 - . . |
. A4 C#5 E5 F#5 - E5 C#5 | B4 - F#4 - - - . . |
G4 B4 . D5 F#5 - E5 - | . D5 A4 - F#4 - . E4 |
G4 - - B4 D5 - . E5 | C#5 - - B4 A4 - . .
""")
WINDOW = staff("""
. . B4 - F#5 - . D5, | C#5 - . A4 E5 - - . |
B4 - . A4 G4 - . . | . F#4 A4 - D5 - . . |
. . E5 - B4 - . G4 | F4 - G4 - A#4 - D5 - |
A4 - - . . F#4 A4 - | E4 - . . . . . .
""")
REED = staff("""
G4 - - . . A4 B4 - | . . E4 - G4 - . . |
F#4 - - - . E4 C#4 - | D4 - B3 - - - . . |
. . . . B3 - D4 - | . F#4 A4 - - . . . |
G4 - B4 - A4 - F#4 - | E4 - - . . . . .
""")
LANTERN = staff("""
F#4 - A4 - . . E5 - | . . . . . C#5 D5 C#5 |
B4 - - F#4 . . D5 - | . . . . . . E4 F#4 |
G4 - . B4 D5 - . F#5 | E5 - D5 A4 . . . . |
G4 - B4 - . F#5 E5 D5 | C#5 - - B4 A4 - . .
""")


def paper(x: Arrangement, bar, chords, energy):
    x.bass("piano", bar, chords, 0.44 * energy)
    x.harmony("concert", bar, chords, [(0.48, 1, 0.89), (1, 2, 1.0), (1.48, 3, 0.78)], 0.33 * energy, 0.34)
    for i, c in enumerate(chords):
        t = (bar + i) * 4
        x.phrase(
            "harmony",
            "piano",
            bar + i,
            [(2.03, c[2], 1.82), (2.55, c[3], 1.46, 0.8), (3.5, c[4], 0.45, 0.68)],
            0.298 * energy,
            -0.27,
        )
        if i not in (3, 7):
            x.note("pulse", "plucked", t + 2, c[0], 0.94, 0.325 * energy, 0.15)
        if i in (1, 2, 5, 6):
            x.note("reply", "viola", t + 3.45, c[3], 0.42, 0.179 * energy, 0.37)
        if i in (0, 4, 6):
            x.note("pulse", "pulse", t, "D2" if c[0] == "D2" else c[0], 0.27, 0.13, -0.02)
            x.note("pulse", "pulse", t + 0.288, c[1], 0.19, 0.071, 0.04)


def title(album):
    x = Arrangement(TITLE, album)
    start = 4 if album else 0
    if album:
        x.section("prelude", 0, 4)
        x.lead("vibes", 0, PICKUP, 0.271, 0.19)
        x.pads(0, HEART[:4], 0.097)
        x.harmony("piano", 0, HEART[:4], [(0, 0, 1), (0.52, 1, 0.71), (1.5, 2, 0.58)], 0.45, -0.28, hold=2.66)
        for b in (0, 1, 2):
            x.phrase("pulse", "pulse", b, [(0, "D2", 0.2), (0.31, "A2", 0.21, 0.54)], 0.16, 0.04)
    x.section("theme", start, 8)
    x.quote(start, afternoon())
    x.section("answer", start + 8, 8)
    paper(x, start + 8, PORCH, 1.0)
    x.lead("piano", start + 8, LIFT, 0.638, -0.09, accents=[1, 0.86, 1, 0.84, 1.05, 0.92, 0.95, 0.84])
    x.lead("clarinet", start + 8, REED, 0.215, 0.228, gate=1.023, bus="reply")
    x.pads(start + 8, PORCH, 0.126, "strings", indices=(3, 4), pan=-0.28)
    x.section("window", start + 16, 8)
    x.bass("cello", start + 16, TURN, 0.336, length=3.74, side=-0.24)
    x.lead("tine", start + 16, WINDOW, 0.413, 0.127, gate=0.95)
    x.harmony(
        "harp",
        start + 16,
        TURN,
        [(0, 0, 1.0), (0.96, 2, 0.75), (2.52, 3, 0.79), (3.45, 4, 0.55)],
        0.435,
        -0.302,
    )
    x.harmony("vibes", start + 16, TURN[2:6], [(2.5, 2, 0.68)], 0.185, 0.41)
    x.answer(start + 23, [(2.5, "E5", 0.46), (3, "F#5", 0.71)], voice="piano", strength=0.347)
    if album:
        x.section("reprise", start + 24, 8)
        paper(x, start + 24, HEART, 0.94)
        x.lead("strings", start + 24, LANTERN, 0.286, -0.23, gate=1.04)
        x.lead("piano", start + 24, QUESTION, 0.507, -0.04)
        x.lead("concert", start + 28, QUESTION[4:], 0.236, 0.36, lag=0.026, bus="reply")
        x.section("postlude", 36, 4)
        x.lead("flute", 36, LIFT[:4], 0.203, 0.25, gate=1.016)
        paper(x, 36, PORCH[:4], 0.84)
        x.section("coda", 40, 8)
        x.lead("piano", 40, SIGH, 0.531, -0.11)
        x.bass("piano", 40, ARRIVE[:7], 0.385)
        x.harmony("concert", 40, ARRIVE[:7], [(0.46, 1, 0.92), (1.5, 3, 0.83), (2, 2, 0.95)], 0.248, 0.32)
        x.answer(46, [(2, "E5", 0.39), (2.5, "F#5", 0.83)], strength=0.099)
        x.ending("F#3 B3 D4 E4", high="A4")
    else:
        x.section("return", 24, 8)
        paper(x, 24, HEART, 0.982)
        x.lead("piano", 24, LANTERN, 0.62, -0.122)
        x.lead("strings", 24, LANTERN, 0.205, 0.23, gate=1.08, bus="reply")
        x.answer(
            30,
            [(0, "D5", 0.83), (1, "A4", 0.87), (2.5, "E5", 0.45), (3, "F#5", 1)],
            voice="vibes",
            strength=0.174,
        )
    return x.complete()


# An independent melody in the left hand. The electric piano answers one beat late.
HELLO = staff("""
. A3 D4 - E4 F#4 - . | . . . E4 F#4 - A4 - |
B4 - A4 - F#4 . E4 - | . . . . A3 B3 C#4 - |
D4 - A3 - . E4 F#4 - | E4 - - A3 C#4 - . . |
. . D4 - B3 - E4 - | C#4 - . . . . A3 .
""")
LETTER = staff("""
. . . . B4 A4 - F#4 | E4 - A4 C#5 - . B4 A4 |
. . . . E5 D5 - . | . . A4 - F#4 - E4 - |
. . A4 - B4 D5 - . | C#5 - . A4 . . F#4 A4 |
G4 - . F#4 E4 - B4 - | A4 - - - - . . .
""")
INK = harmony("""
D2 A2 F#3 A3 D4 | F#2 E3 A3 B3 C#4 | G2 D3 G3 B3 E4 | A2 E3 G3 B3 C#4 |
B2 D3 F#3 A3 C#4 | F#2 C#3 E3 A3 C#4 | G2 D3 G3 B3 E4 | A2 E3 G3 A3 E4
""")
THREAD = staff("""
. . . F#4 A4 - D5 - | . C#5 B4 A4 E4 - . . |
G4 - - D5 B4 - A4 - | F#4 - - - . . E4 F#4 |
. . G4 B4 D5 - E5 - | D5 - A#4 - G4 . . . |
A4 - D5 - . . A4 - | E4 - . . . . . .
""")
MIRROR = staff("""
. . . . D5 - A4 - | . . E5 - F#5 - - . |
. . . B4 D5 - - . | . . . E5 C#5 - . . |
. . . . . D5 A4 - | . E5 C#5 - . . . . |
. . . B4 A4 - G4 - | . . C#5 - - . . .
""")


def ink(x, b, chords, strength):
    x.harmony(
        "marimba",
        b,
        chords,
        [(0, 1, 0.9), (1.5, 2, 0.67), (2, 3, 0.78), (3.5, 2, 0.5)],
        0.315 * strength,
        0.337,
        hold=0.52,
    )
    x.bass("tine", b, chords, 0.46 * strength)
    x.pads(b, chords, 0.091 * strength, indices=(2, 3, 4), pan=-0.205)
    for n, chord in enumerate(chords):
        if n % 4 != 3:
            x.note("pulse", "plucked", 4 * (b + n) + 2, chord[1], 0.92, 0.312 * strength, -0.13)
        if n in (1, 5):
            x.answer(b + n, [(0.9, "E5", 0.33), (1.47, "F#5", 0.34, 0.88)], strength=0.111)


def connection(album):
    x = Arrangement(CONNECT, album)
    at = 4 if album else 0
    if album:
        x.section("envelope", 0, 4)
        x.lead("vibes", 0, MIRROR[:4], 0.265, 0.33)
        x.harmony("tine", 0, INK[:4], [(0, 0, 1.0), (0.5, 1, 0.62), (2, 3, 0.61)], 0.42, -0.22, hold=2.23)
        x.answer(3, [(3.5, "A3", 0.44)], voice="clarinet", strength=0.205)
    x.section("call", at, 8)
    ink(x, at, INK, 1.0)
    x.lead("clarinet", at, HELLO, 0.373, -0.195, gate=1.029)
    x.lead("piano", at, MIRROR, 0.401, 0.241, bus="reply")
    x.section("answer", at + 8, 8)
    ink(x, at + 8, PORCH, 1.0)
    x.lead("piano", at + 8, LETTER, 0.583, -0.139, gate=0.932)
    x.lead("viola", at + 8, REED, 0.252, 0.24, bus="reply")
    x.harmony("concert", at + 8, PORCH, [(0.5, 4, 1.0), (2.5, 2, 0.78)], 0.227, -0.38)
    x.section("hands", at + 16, 8)
    x.lead("harp", at + 16, THREAD, 0.509, 0.032)
    x.lead("vibes", at + 16, MIRROR, 0.214, 0.285, bus="reply")
    x.bass("piano", at + 16, TURN, 0.46)
    x.harmony("tine", at + 16, TURN, [(1, 2, 0.83), (2.49, 4, 0.9)], 0.26, -0.344)
    x.pads(at + 16, TURN, 0.13, "cello", (1,), -0.23)
    x.section("both", at + 24, 8)
    ink(x, at + 24, INK, 0.94)
    x.lead("tine", at + 24, HELLO, 0.497, -0.182)
    x.lead("flute", at + 24, MIRROR, 0.206, 0.19, bus="reply", gate=1.04)
    if album:
        x.section("signature", 36, 4)
        x.lead("piano", 36, QUESTION[:4], 0.578, -0.08)
        ink(x, 36, HEART[:4], 0.9)
        x.section("seal", 40, 8)
        x.lead("clarinet", 40, SIGH, 0.362, 0.079, gate=1.018)
        x.harmony("piano", 40, ARRIVE[:7], [(0, 1, 0.96), (0.51, 2, 0.76), (1.96, 3, 0.81)], 0.316, -0.32)
        x.bass("tine", 40, ARRIVE[:7], 0.357)
        x.answer(
            46,
            [(2, "D4", 0.45), (2.5, "A3", 0.39), (3, "E4", 0.4), (3.5, "F#4", 0.37)],
            voice="vibes",
            strength=0.184,
        )
        x.ending("A3 D4 E4 F#4", piano="tine", tail="piano")
    return x.complete()


TRACKS = (title, connection)
