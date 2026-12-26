"""Accepted local soundtrack commands. The player owns selection and timing."""

from typing import Literal, get_args

Track = Literal[
    "title", "connection", "daily", "night", "uplift", "comfort", "morning", "evening",
    "early", "window", "summer", "lamp",
]
MusicCommand = Literal["next", "auto", Track]
MUSIC_COMMANDS = get_args(MusicCommand)
