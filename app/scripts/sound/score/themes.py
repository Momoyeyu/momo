"""Shared material: a fourth falling into an upward step, and its response."""

from notation import harmony, staff

HEART = harmony("""
D2 A2 F#3 A3 E4 | C#2 E3 A3 B3 E4 | B1 F#2 D3 A3 C#4 | A1 E3 F#3 A3 C#4 |
G2 D3 G3 B3 D4 | F#2 D3 A3 D4 E4 | E2 B2 G3 B3 D4 | A2 E3 G3 B3 C#4
""")
PORCH = harmony("""
G2 D3 F#3 B3 D4 | A2 E3 G3 B3 C#4 | F#2 C#3 A3 C#4 E4 | B2 F#3 A3 D4 F#4 |
E2 B2 G3 D4 F#4 | F#2 D3 A3 C#4 E4 | G2 D3 B3 D4 F#4 | A2 E3 G3 B3 E4
""")
TURN = harmony("""
B2 F#3 A3 D4 F#4 | F#2 E3 A3 C#4 E4 | G2 D3 F#3 B3 A4 | D2 A2 D3 F#3 E4 |
E2 B2 D3 G3 B3 | G2 D3 G3 A#3 D4 | D2 A2 E3 F#3 A3 | A2 E3 G3 C#4 E4
""")
ARRIVE = harmony("""
G2 D3 G3 B3 D4 | G2 D3 G3 A#3 D4 | F#2 D3 A3 D4 E4 | B2 F#3 A3 C#4 D4 |
E2 B2 G3 B3 D4 | A2 E3 G3 B3 C#4 | D2 A2 F#3 A3 E4 | D2 A2 F#3 B3 E4
""")
QUESTION = staff("""
D5 - A4 - . E5 F#5 - | . . E5 - C#5 B4 A4 - |
D5 - A4 F#4 G4 - E4 - | F#4 - - - . . A4 B4 |
A4 - D5 - F#5 G5 F#5 D5 | . . C#5 B4 A4 - - - |
B4 - E5 D5 B4 - C#5 - | D5 - - - . . . .
""")
PICKUP = staff("""
. . . . D4 - A3 - | . . . . E4 F#4 - . |
. . . B3 D4 - F#4 - | E4 - - - . . . A4,
""")
# Only the album's final bar gets the last chord. The loop keeps its dominant.
SIGH = staff("""
B4 - A4 - G4 - F#4 - | G4 - - A#4 D5 - - . |
A4 - - - . . F#4 A4 | B4 - . A4 F#4 - . . |
G4 - F#4 - E4 - D4 - | E4 - A4 - C#5 - B4 A4 |
D5 - - - - - . . | . . . . . . . .
""")
