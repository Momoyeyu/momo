"""The built-in cast and the performance vocabulary shared by both portraits."""
from typing import Literal, get_args

PortraitId = Literal["momo-k1", "momo-k2"]
Face = Literal["happy", "curious", "surprised", "shy", "pout", "concern"]
Gesture = Literal["show-letter", "open-journal", "hold-gamepad"]

PORTRAITS: tuple[PortraitId, ...] = get_args(PortraitId)
DEFAULT_AVATAR = PORTRAITS[0]
FACES: tuple[Face, ...] = get_args(Face)
GESTURES: tuple[Gesture, ...] = get_args(Gesture)


def on_stage(presentation: dict | None) -> bool:
    """A settings choice alone never enables cues in headless or remote turns."""
    return bool(presentation and presentation.get("avatarId") in PORTRAITS)
