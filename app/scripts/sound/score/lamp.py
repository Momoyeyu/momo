"""One Light Left On. A two-beat answer gradually learns the longer phrase."""

from notation import Arrangement, Piece, harmony, staff

LAMP = Piece("lamp", "灯还留着", "One Light Left On", "灯りはそのまま", 63, "E minor", 0.025, 1.34)

PAGE = harmony("""
E2 B2 G3 D4 F#4 | D2 A2 F#3 B3 D4 | C2 G2 E3 B3 D4 | B1 F#2 D3 A3 D4 |
A1 E2 G3 B3 C4 | D2 A2 F#3 C4 E4 | G2 D3 G3 B3 D4 | F#2 D3 A3 B3 E4
""")
PENCIL = harmony("""
C2 G2 E3 G3 B3 | B1 D3 G3 B3 D4 | A1 E2 G3 C4 E4 | D2 A2 G3 B3 D4 |
B1 F#2 A3 D4 F#4 | E2 B2 G3 C#4 E4 | A1 E2 G3 B3 E4 | B1 F#2 A3 D#4 F#4
""")
BEND = harmony("""
E2 B2 G3 B3 D4 | D2 A2 F#3 B3 E4 | C2 G2 E3 B3 D4 | C2 G2 D#3 A3 D4 |
B1 F#2 G3 B3 D4 | A1 E2 G3 B3 E4 | G2 D3 G3 B3 D4 | F#2 D3 A3 C4 E4
""")
TURNOVER = harmony("""
C2 G2 E3 B3 D4 | D2 A2 F#3 B3 E4 | G2 D3 G3 B3 D4 | B1 F#2 A3 D#4 F#4 |
C2 G2 E3 B3 E4 | E2 B2 G3 B3 F#4 | A1 E2 G3 C4 E4 | D2 A2 F#3 C4 E4
""")

DRAW = staff("""
. . . B4, D5 - . F#4 | . . . B4, D5 - . G4 |
. . . B4, D5 - . E4 | . . . . . . . B3,
""")
ASK = staff("""
E4 - - . B4 . D5 - | . . A4 - . . . F#4, |
G4 - E4 - . . B3 D4 | . . . . E4 F#4 - . |
. . C5 - B4 . G4 - | . E4 . A4 - - . F#4, |
G4 - - - . B4 D5 - | . . . B4 - . . D4,
""")
HALF = staff("""
. E4 G4 - . . . B4 | . D5 B4 - - . . . |
. B4 C5 . . G4 E4 - | D4 - - - . . . . |
F#4 - - . . A4 B4 D5 | C#5 - B4 . . G4 . . |
. A4 . E4 . . G4 - | F#4 - - - . D#4, . .
""")
TELL = staff("""
E5 - . B4 G4 - . . | B4 - A4 . . F#4 E4 - |
. G4 B4 D5 - . E5 - | . . D#5 - . . A4 C5 |
B4 - . . D4 - G4 - | . A4 - . E4 G4 A4 - |
G4 - . D5 - - B4, . | A4 - - - . . . D4
""")
RETURN = staff("""
E4 - - B4 D5 - . F#4 | G4 . . E4 - . . B3, |
D4 - . G4 B4 . D5 - | . . . A4 D#4 - . F#4 |
E4 - . B4 C5 - B4 - | . . G4 - . . F#4 . |
E4 - G4 . B4 . C5 - | . . A4 - . F#4 G4 -
""")
EVEN = staff("""
G4 - . F#4 E4 - . B3 | D4 - - . . . F#4 A4 |
G4 - E4 . B3 - . D4 | . E4 . D4 - . . . |
C4 - - . C5 - B4 A4 | . E4 G4 - F#4 - . D4 |
G4 - - . . . . B4 | . A4 . . . . . .
""")


def left(x, start, sequence, touch, *, full=False):
    # A rocking broken chord. The changing last eighth prevents an ostinato
    # from competing with the starts of short spoken replies.
    for bar, (root, fifth, low, color, high) in enumerate(sequence):
        at = 4 * (start + bar)
        x.note("pulse", "piano", at, root, 3.38, 0.341 * touch, -0.107)
        x.note("harmony", "tine", at + 0.524, fifth, 2.4, 0.263 * touch, 0.164)
        if bar % 4 != 3:
            x.note("harmony", "concert", at + 1.046, low, 1.835, 0.219 * touch, -0.254)
            x.note("harmony", "concert", at + 1.57, color, 2.108, 0.181 * touch, -0.193)
        if bar in (0, 1, 3, 5, 6):
            x.note("harmony", "tine", at + 2.571, high, 1.426, 0.176 * touch, 0.136)
        if bar in (0, 4, 7):
            x.note("reply", "harp", at + 3.19, color, 0.88, 0.185 * touch, 0.36)
        if full and bar not in (3, 7):
            x.note("pulse", "cello", at + 0.024, low, 3.84, 0.121 * touch, -0.316)
            x.note("harmony", "piano", at + 2.074, fifth, 1.335, 0.176 * touch, -0.26)
            x.note("harmony", "piano", at + 2.503, low, 1.222, 0.178 * touch, -0.23)


def lamp(album):
    x = Arrangement(LAMP, album)
    a = 4 if album else 0
    if album:
        x.section("keep a light on", 0, 4)
        x.lead("tine", 0, DRAW, 0.271, 0.181, gate=0.823)
        x.lead("piano", 0, DRAW, 0.386, -0.21, transpose=-12, lag=0.019, gate=0.894)
        x.bass("piano", 0, PAGE[:3], 0.327, length=3.57)
        x.answer(3, [(0, "G4", 1.95), (1.5, "F#4", 1.86)], voice="concert", strength=0.174, side=0.07)
    x.section("a small question", a, 8)
    left(x, a, PAGE, 0.908)
    x.lead("piano", a, ASK, 0.484, -0.09, gate=0.939, lag=0.027, accents=(1, 0.887, 0.974, 0.82))
    x.answer(a + 1, [(2.01, "B4", 0.45), (2.51, "D5", 0.76)], strength=0.121, side=0.284)
    x.answer(a + 3, [(0.89, "A4", 0.935), (1.49, "F#4", 0.78)], voice="vibes", strength=0.161, side=0.19)
    x.answer(a + 7, [(0.17, "A4", 0.766), (0.54, "E5", 0.712)], voice="spark", strength=0.082, side=0.31)
    x.section("room tone", a + 8, 8)
    left(x, a + 8, PENCIL, 0.856)
    x.pads(a + 8, PENCIL, 0.077, indices=(2, 3), pan=-0.217)
    x.lead("clarinet", a + 8, HALF, 0.238, 0.11, lag=0.069, gate=0.858)
    x.lead("piano", a + 8, HALF[0:4], 0.243, -0.167, transpose=-12, gate=0.935, bus="reply")
    x.answer(a + 11, [(1.267, "G4", 0.66), (2, "D5", 1.225)], voice="piano", side=-0.11, strength=0.355)
    x.answer(a + 15, [(1.121, "D#5", 0.925), (1.96, "B4", 0.88)], voice="tine", strength=0.2)
    x.section("the whole answer", a + 16, 8)
    left(x, a + 16, BEND, 0.94, full=True)
    x.lead("piano", a + 16, TELL, 0.529, -0.081, gate=0.956, lag=0.02)
    x.pads(a + 16, BEND, 0.084, voice="strings", indices=(3, 4), pan=0.177)
    x.lead("tine", a + 16, TELL[0:4], 0.157, 0.283, transpose=-12, bus="reply", lag=0.074)
    b = a + 24
    if album:
        x.section("before sleep", b, 8)
        left(x, b, TURNOVER, 0.728)
        x.lead("tine", b, RETURN, 0.365, -0.024, gate=0.932)
        x.lead("cello", b, RETURN[0:4], 0.18, -0.266, transpose=-12, bus="reply", lag=0.134, gate=0.967)
        x.answer(b + 1, [(2.087, "A4", 0.553), (2.58, "B4", 0.934)], voice="piano", strength=0.364)
        x.answer(b + 5, [(0.064, "G5", 0.82), (0.983, "E5", 1.38)], voice="piano", strength=0.341)
        b += 8
    x.section("still awake", b, 8)
    left(x, b, PAGE, 0.943, full=True)
    x.lead("piano", b, EVEN, 0.456, -0.094, gate=0.973, lag=0.021)
    x.lead("concert", b + 4, EVEN[4:], 0.172, 0.288, lag=0.055, bus="reply")
    x.answer(b + 1, [(1.594, "A4", 0.74), (2.106, "B4", 0.632)], voice="vibes", strength=0.198)
    if album:
        x.section("good night", 44, 4)
        left(x, 44, TURNOVER[4:7], 0.74)
        x.lead("piano", 44, ASK[:3], 0.432, -0.138, gate=0.935)
        x.chord("harmony", "concert", 186, "D3 A3 F#4", 1.728, 0.201, 0.176, roll=0.06)
        x.ending("D3 A3 B3 D4", low="G2", high="G4", tail="piano")
        x.answer(47, [(1.11, "A4", 1.17), (2.22, "B4", 1.49)], voice="tine", strength=0.173, side=0.262)
    return x.complete()
