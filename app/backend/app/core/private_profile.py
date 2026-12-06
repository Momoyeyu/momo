"""Profile-scoped stores outside the portable life archive."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile

_PRIVATE_DIRECTORY = ".momo-private"
_PREVIOUS_DIRECTORY = ".workbuddy"
_STORE_FILENAMES = {
    "social": re.compile(r"accounts\.json"),
    "credentials": re.compile(r"cred_[0-9a-f]{32}\.json"),
}


def _profile_key(root: Path) -> str:
    return hashlib.sha256(str(root).encode()).hexdigest()[:20]


def store_directory(data_directory: Path, store: str) -> Path:
    root = data_directory.resolve()
    return root.parent / _PRIVATE_DIRECTORY / _profile_key(root) / store


def _reject_links(path: Path) -> None:
    if any(part.is_symlink() for part in (path, *path.parents)):
        raise PermissionError("Private profile storage is unavailable")


def _check_file(info: os.stat_result) -> None:
    if not stat.S_ISREG(info.st_mode):
        raise PermissionError("Private profile storage expects a regular file")
    if os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise PermissionError("Private profile file permissions are unsafe")


def migrate_private_stores(data_directory: Path) -> None:
    """Atomically import previous settings under the current profile lock."""
    root = data_directory.resolve()
    key = _profile_key(root)
    for store, filename in _STORE_FILENAMES.items():
        destination = store_directory(root, store)
        if destination.exists():
            continue
        source = root.parent / _PREVIOUS_DIRECTORY / store / key
        if not source.is_dir():
            continue
        _reject_links(source)
        files = sorted(child for child in source.iterdir() if filename.fullmatch(child.name))
        if not files:
            continue
        _reject_links(destination)
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with tempfile.TemporaryDirectory(prefix=".private-import-", dir=destination.parent) as temp:
            staging = Path(temp)
            folder = staging / store
            folder.mkdir(mode=0o700)
            for file in files:
                if file.is_symlink():
                    raise PermissionError("Private profile storage is unavailable")
                fd = os.open(file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
                with os.fdopen(fd, "rb") as handle:
                    _check_file(os.fstat(handle.fileno()))
                    with open(folder / file.name, "xb", opener=_open_private) as copied:
                        shutil.copyfileobj(handle, copied)
                        copied.flush()
                        os.fsync(copied.fileno())
            folder.rename(destination)


def _open_private(path, flags):
    return os.open(path, flags, 0o600)
