"""Eight-bar quotations of the four-note theme in three orchestrations."""

from session import Score

THEME = [
    [(0, "D5", 0.9), (1, "A4", 1.04, 0.76), (2.5, "E5", 0.46, 0.78), (3, "F#5", 1.51, 0.89)],
    [(1, "E5", 0.59, 0.72), (1.75, "C#5", 0.24, 0.59), (2, "B4", 0.76, 0.79), (3, "A4", 0.75, 0.68)],
    [
        (0.5, "D5", 0.5, 0.89),
        (1, "A4", 0.91, 0.72),
        (2, "G4", 0.42, 0.65),
        (2.5, "F#4", 0.43, 0.6),
        (3, "E4", 0.71, 0.68),
    ],
    [(0, "F#4", 1.91, 0.86), (2.75, "A4", 0.21, 0.54), (3, "B4", 0.72, 0.68)],
    [
        (0, "A4", 0.62, 0.85),
        (0.75, "D5", 0.29, 0.69),
        (1.25, "F#5", 0.54),
        (2, "G5", 0.41, 0.92),
        (2.5, "F#5", 0.55, 0.81),
        (3, "D5", 1.41, 0.86),
    ],
    [(0.75, "C#5", 0.26, 0.68), (1, "B4", 0.89, 0.73), (2, "A4", 1.33, 0.65)],
    [(0, "E5", 1.09, 0.83), (1.5, "D5", 0.4, 0.67), (2.0, "B4", 0.63, 0.73), (3, "C#5", 0.83, 0.68)],
    [(0, "D5", 2.78, 0.83)],
]

HOME = [
    ("D3", "A3 D4 E4 F#4"),
    ("C#3", "A3 C#4 E4 G4"),
    ("B2", "F#3 B3 D4 A4"),
    ("A2", "F#3 A3 C#4 E4"),
    ("G2", "D3 G3 B3 D4"),
    ("F#2", "D3 F#3 A3 E4"),
    ("E2", "B2 G3 B3 D4"),
    ("D2", "A2 F#3 A3 E4"),
]


def afternoon():
    x = Score(76, 8)
    for b, (bass, voicing) in enumerate(HOME):
        t = b * 4
        x.phrase("melody", "piano", b, THEME[b], 0.67, -0.081)
        a, c, d, e = voicing.split()
        x.note("harmony", "piano", t + 0.02, bass, 2.88, 0.49, -0.21)
        x.phrase(
            "harmony",
            "concert",
            b,
            [
                (0.49, a, 1.83, 0.85),
                (1.04, c, 1.58),
                (1.5, d, 1.4, 0.77),
            ],
            0.333,
            0.32,
        )
        if b != 7:
            x.note("pulse", "plucked", t + 2.008, bass, 0.99, 0.38, 0.15)
            x.phrase(
                "harmony",
                "piano",
                b,
                [
                    (2.48, a, 1.24, 0.73),
                    (3, c, 0.88, 0.86),
                    (3.49, d, 0.62, 0.65),
                ],
                0.326,
                -0.28,
            )
        if b in (0, 3, 5, 7):
            x.note("reply", "vibes", t + 2.5, e, 1.14, 0.169, 0.34)
        if b in (1, 3, 5):
            x.phrase("reply", "viola", b, [(2.52, e, 0.51), (3.5, d, 0.46, 0.74)], 0.26, 0.34)
        if b in (3, 4, 5, 6, 7):
            x.note("harmony", "cello", t, c, 3.8, 0.22, -0.33)
        if b == 6:
            x.chord("harmony", "piano", t + 2.75, "A2 E3 G3", 1.2, 0.41, -0.09)
    x.phrase("reply", "spark", 7, [(1.54, "E5", 0.31), (2, "F#5", 0.55, 0.78)], 0.143, 0.31)
    return x


CAFE = [
    ("D2", "A2", "C#3", "F#3 B3 C#4 E4"),
    ("C#2", "E2", "D2", "E3 A3 C#4 G4"),
    ("B1", "F#2", "A#1", "D3 A3 C#4 F#4"),
    ("A1", "E2", "G#2", "C#3 F#3 A3 E4"),
    ("G2", "D2", "G2", "B3 D4 F#4 A4"),
    ("F#2", "D2", "F#2", "A3 C#4 E4 F#4"),
    ("E2", "A1", "C#2", "G3 B3 D4 F#4"),
    ("D2", "A2", "E2", "F#3 A3 B3 E4"),
]


def cafe():
    x = Score(84, 8, swing=0.083, space=0.74)
    for b, (bass, fifth, approach, chord) in enumerate(CAFE):
        t = b * 4
        x.phrase("melody", "upright", b, THEME[b], 0.56, -0.115)
        x.chord("harmony", "tine", t + (0.49 if b % 2 else 0.018), chord, 1.22, 0.265, 0.24)
        if b != 7:
            x.chord(
                "harmony",
                "tine",
                t + (2.46 if b % 2 else 2.02),
                chord if b != 6 else "G3 A3 C#4 F#4",
                0.59,
                0.236,
                0.31,
            )
        x.note("pulse", "bass", t, bass, 1.33, 0.558, -0.03)
        if b != 7:
            x.phrase("pulse", "bass", b, [(2, fifth, 0.87), (3.5, approach, 0.37, 0.83)], 0.43, 0.01)
        for h in range(8 if b < 7 else 2):
            x.note(
                "pulse",
                "shaker",
                t + 0.5 * h,
                42 + (h % 2),
                0.182,
                0.044 * (1.39 if h in [2, 6] else 1),
                0.396,
            )
        for h in ([0, 1.5, 2, 3] if b % 2 == 0 else [0, 1, 2.5, 3]) if b < 7 else [0]:
            x.note(
                "pulse",
                "cajon",
                t + h,
                36 if h in (0, 2, 2.5) else 38,
                0.178,
                0.151 if int(h) == h else 0.08,
                -0.15,
            )
        if b in (1, 3, 5, 7):
            x.phrase(
                "reply",
                "marimba",
                b,
                [(2.5, chord.split()[-2], 0.46), (3, chord.split()[-1], 0.68, 0.81)],
                0.241,
                0.32,
            )
    return x


DUSK = [
    ("B2", "D3 F#3 A3"),
    ("F#2", "C#3 E3 A3"),
    ("G2", "B2 D3 A3"),
    ("D3", "A3 D4 E4"),
    ("B2", "F#3 B3 D4"),
    ("F#2", "C#3 E3 A3"),
    ("G2", "B2 D3 G3"),
    ("D2", "A2 F#3 E4"),
]


def moon():
    x = Score(64, 8, space=1.42)
    for b, (bass, voicing) in enumerate(DUSK):
        t = b * 4
        a, c, d = voicing.split()
        x.phrase("melody", "vibes", b, THEME[b], 0.395, -0.109)
        x.chord("harmony", "ribbon", t, voicing, 3.68, 0.124, 0.126, roll=0.12)
        x.note("pulse", "piano", t + 0.04, bass, 3.4, 0.546, -0.083)
        x.note("harmony", "cello", t, a, 3.93, 0.222, -0.308)
        if b < 7:
            x.phrase(
                "harmony",
                "harp",
                b,
                [(0.94, c, 1.62, 0.93), (1.5, d, 1.22, 0.85), (2.75, a, 1.05)],
                0.277,
                0.327,
            )
        if b in (1, 3, 5):
            x.note("reply", "flute", t + 0.21, ("A4", "F#4", "E4")[b // 2], 2.55, 0.11, 0.36)
        if b == 7:
            x.phrase("reply", "tine", b, [(1.5, "E4", 0.52), (2.04, "F#4", 1.31, 0.91)], 0.256, -0.36)
    return x
