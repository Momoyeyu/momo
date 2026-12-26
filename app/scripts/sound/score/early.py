"""Half a Beat Early. A piano interrupts, a clarinet answers a little behind it."""

from notation import Arrangement, Piece, harmony, staff

EARLY = Piece("early", "抢半拍", "Half a Beat Early", "半拍フライング", 112, "F major", 0.112, 0.79)

# F6/9  E half-dim  A7b9  Dm9   –   the bass walks in when the lead sits out.
TABLE = harmony("""
F2 C3 A3 D4 G4 | E2 A#2 G3 D4 A#4 | A1 E3 G3 C#4 A#4 | D2 A2 F3 C4 E4 |
G2 D3 F3 A#3 D4 | C2 G2 E3 A#3 D4 | A1 E3 G3 C4 F4 | D2 A2 F#3 C4 E4
""")
DOOR = harmony("""
G2 D3 F3 A#3 D4 | C2 G2 E3 A#3 D4 | F2 C3 A3 D4 G4 | A2 E3 G3 C#4 F4 |
D2 A2 F3 C4 E4 | G2 D3 F3 B3 E4 | G2 D3 F3 A#3 D4 | C2 G2 E3 A#3 A4
""")
GLANCE = harmony("""
A#1 F2 A3 C4 D4 | A#1 F2 G#3 C4 D4 | A1 E3 G3 C4 F4 | D2 A2 F#3 C4 E4 |
G2 D3 F3 A#3 D4 | G#2 D3 F3 B3 D4 | A2 E3 G3 C4 F4 | A2 E3 G3 C#4 A#4
""")
STAIRS = harmony("""
D2 A2 F3 C4 E4 | C2 G2 E3 A3 D4 | B1 F3 A3 D4 F4 | A#1 F2 G#3 C4 D4 |
A1 E3 G3 C4 F4 | D2 A2 F#3 C4 E4 | G2 D3 F3 A#3 D4 | C2 G2 E3 A#3 D4
""")

KNOCK = staff("""
. . . C5, . A4 . F4 | . . . D5 . A#4 . G4 | . E5 . C#5 A#4 . G4 . | A4 - . . . . G4, A4
""")
QUESTION = staff("""
. C5, A4 . . G4 A4/C5 D5+ | . . G4 . D5 - A#4 . |
A4 . G4 A#4 . E5 - C#5, | D5 - - . . . . A4 |
. F4 A#4 - . D5 C5, A#4 | G4 . E4 D4 . . . E4, |
F4 - . C5 - A4, G4 . | . . E4 F#4 A4 - . C5,
""")
REPLY = staff("""
D5 - . . A#4 A4 G4 . | A4 . G4 E4 D4 - . C4 |
. F4 A4 . C5 - . A4 | . . G4 A4 A#4 . C#5, . |
E5 - D5 C5 . . A4 . | B4 . D5 E5 . B4 G4 . |
A#4 - - . . A4 G4 F4 | E4 - . . . G4 A4 C5,
""")
LOOK = staff("""
D5 - - . . C5 F5 . | D5 . C5 . . G#4 . G4 |
A4 - - . . . C5 A4 | F#4 . A4 . D5 - C5 . |
A#4 - . A4 G4 . D4 . | F4 . G#4 B4 . D5 - . |
C5 - A4 G4 . E4 . G4 | C#5 - - . . . . A4
""")
DANCE = staff("""
. A4 D5 . . F5 - E5 | C5 - . . A4 . G4 . |
. F4 A4 B4 D5 . . F5 | G#5 - . . F5 D5 C5 . |
A4 - C5 . . G4, E4 . | . F#4 A4 C5 . E5 . D5 |
A#4 . G4 F4 . . A#4 . | E5 - . D5 C5 A#4 G4 .
""")
LAST = staff("""
. D5 . . A4 - C5, D5/E5 | . G5 - . E5 D5 . . |
C5 . A4 D5 . G4 . F4 | . E4 . . C#5, D5 E5 . |
F5 - E5 . D5 C5 . A4 | B4 - . G4 . D5 E5 . |
D5 . A#4 G4 . A4 . F4 | E4 - . G4 A4 . . C5,
""")
WALK = {
    "F2": ("C3", "E2"),
    "E2": ("A#2", "G2"),
    "A1": ("E2", "C#2"),
    "D2": ("A2", "F#2"),
    "G2": ("D3", "B1"),
    "C2": ("G2", "E2"),
    "A2": ("E2", "C#2"),
    "A#1": ("F2", "G#1"),
    "G#2": ("D3", "G#1"),
    "B1": ("F2", "B1"),
}


def pocket(x, bar, changes, touch, *, walking=False, space=False):
    for n, (root, fifth, *voicing) in enumerate(changes):
        if space and n == 7:
            continue
        t = (bar + n) * 4
        soft = 0.82 if n in (1, 3, 7) else 1
        top = " ".join(voicing)
        # Different rests on the two sides of the conversation.
        if n % 4 in (0, 2):
            x.chord("harmony", "tine", t + 0.014, top, 1.16, 0.285 * touch, 0.19)
            x.chord("harmony", "upright", t + 2.50, top, 0.36, 0.266 * touch, -0.22)
        else:
            x.chord("harmony", "tine", t + 0.518, top, 0.79, 0.243 * touch, 0.19)
            x.chord("harmony", "tine", t + 2.99, top, 0.572, 0.213 * touch, 0.18)
        step, approach = WALK[root]
        x.note("pulse", "bass", t, root, 1.12, 0.461 * touch * soft, -0.034)
        if walking and n not in (3, 7):
            x.note("pulse", "bass", t + 1, fifth, 0.77, 0.302 * touch, -0.05)
            x.note("pulse", "bass", t + 2.017, step, 0.86, 0.358 * touch, -0.05)
            x.note("pulse", "bass", t + 3.018, approach, 0.724, 0.338 * touch, -0.05)
        elif n != 7:
            x.note("pulse", "bass", t + 2.021, step, 0.641, 0.349 * touch, -0.04)
            if n in (2, 5):
                x.note("pulse", "bass", t + 3.506, approach, 0.34, 0.243 * touch, -0.04)
        if space and n < 4:
            continue
        for beat, key, velocity in ((0, 36, 0.161), (1.031, 37, 0.119), (3.028, 38, 0.139)):
            if n == 7 and beat > 2:
                break
            x.note("pulse", "cajon", t + beat, key, 0.15, velocity * touch, -0.18)
        for beat in (0, 0.5, 1.5, 2, 2.5, 3.5) if walking else (0.5, 1.5, 2.5, 3.5):
            if n in (3, 7) and beat >= 2:
                break
            x.note(
                "pulse",
                "shaker",
                t + beat,
                44 + int(beat * 2) % 2,
                0.094,
                touch * (0.044 if beat in (1.5, 3.5) else 0.028),
                0.46,
            )


def early(album):
    x = Arrangement(EARLY, album)
    a = 4 if album else 0
    if album:
        x.section("knuckles on the desk", 0, 4)
        x.lead("upright", 0, KNOCK, 0.547, -0.12, gate=0.65)
        x.lead("viola", 0, KNOCK, 0.19, 0.27, transpose=-12, gate=0.7, lag=0.024, bus="reply")
        x.bass("bass", 0, TABLE[:4], 0.325, length=0.8)
    x.section("you go first", a, 8)
    pocket(x, a, TABLE, 0.957)
    x.lead("piano", a, QUESTION, 0.574, -0.128, gate=0.82)
    x.answer(
        a + 3,
        [(1.67, "F4", 0.39), (2.02, "G4", 0.46), (2.57, "A4", 0.52)],
        voice="clarinet",
        side=0.27,
        strength=0.252,
    )
    x.answer(a + 7, [(0, "A4", 0.35), (0.53, "E5", 0.36)], voice="vibes", side=0.27, strength=0.21)
    x.section("no, you", a + 8, 8)
    pocket(x, a + 8, DOOR, 0.9, space=True)
    x.lead("clarinet", a + 8, REPLY, 0.298, 0.099, gate=0.83, lag=0.052, accents=(1, 0.92, 0.96, 0.85))
    x.lead("piano", a + 8, REPLY[0:2], 0.288, -0.175, transpose=-12, gate=0.56, bus="reply")
    x.answer(
        a + 12,
        [(1.53, "D5", 0.31), (2.04, "F5", 0.49), (3.04, "E5", 0.29)],
        voice="piano",
        side=-0.27,
        strength=0.38,
    )
    x.section("shared punch line", a + 16, 8)
    pocket(x, a + 16, GLANCE, 0.917)
    x.lead("vibes", a + 16, LOOK, 0.348, 0.078, gate=0.75)
    x.lead("upright", a + 16, LOOK, 0.411, -0.108, transpose=-12, gate=0.91, lag=0.024)
    x.pads(a + 18, GLANCE[2:6], 0.053, indices=(2, 3), pan=0.19)
    back = a + 24
    if album:
        x.section("walk to the window", back, 8)
        pocket(x, back, STAIRS, 1.04, walking=True)
        x.lead("piano", back, DANCE, 0.61, -0.098, gate=0.85)
        x.harmony(
            "viola",
            back,
            STAIRS,
            [(0.5, 2, 0.85), (1.52, 3, 0.78), (3.51, 4, 0.6)],
            0.201,
            0.33,
            hold=0.253,
            bus="reply",
        )
        back += 8
    x.section("both at once", back, 8)
    pocket(x, back, DOOR, 1.0)
    x.lead("piano", back, LAST, 0.578, -0.127, gate=0.86)
    x.answer(back + 1, [(2.52, "G4", 0.38), (3.037, "E4", 0.63)], voice="clarinet", side=0.21, strength=0.243)
    x.answer(back + 3, [(0, "A4", 0.64), (1.04, "G4", 0.63)], voice="clarinet", side=0.21, strength=0.208)
    x.answer(
        back + 6,
        [(1.48, "G5", 0.45), (2.012, "F5", 0.545), (3.51, "D5", 0.37)],
        voice="vibes",
        strength=0.183,
    )
    if album:
        x.section("after you", 44, 4)
        pocket(x, 44, TABLE[:2], 0.704, space=True)
        x.lead("upright", 44, QUESTION[:2], 0.522, -0.07, gate=0.76)
        x.chord("harmony", "tine", 184.49, "E3 A#3 D4 A4", 0.71, 0.24, 0.21)
        x.note("pulse", "bass", 184, "C2", 1.81, 0.42, -0.03)
        x.phrase(
            "melody",
            "clarinet",
            46,
            [(0, "E4", 0.48), (1, "G4", 0.49), (1.55, "A#4", 0.76), (3.45, "A4", 1.02)],
            0.349,
            0.113,
        )
        x.ending("A3 D4 G4 C5", piano="upright", low="F2", high="F5", tail="vibes")
    return x.complete()
