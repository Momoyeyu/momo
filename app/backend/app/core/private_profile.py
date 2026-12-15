"""Profile-scoped stores outside the portable life archive."""

from __future__ import annotations

import hashlib
from pathlib import Path

_PRIVATE_DIRECTORY = ".momo-private"


def _profile_key(root: Path) -> str:
    return hashlib.sha256(str(root).encode()).hexdigest()[:20]


def store_directory(data_directory: Path, store: str) -> Path:
    root = data_directory.resolve()
    return root.parent / _PRIVATE_DIRECTORY / _profile_key(root) / store
