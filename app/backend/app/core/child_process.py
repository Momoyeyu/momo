"""Private stdio children inherit the desktop's process group, never its credentials."""

import os
from pathlib import Path
import subprocess
import sys


def launch(mode: str, **resources: str) -> subprocess.Popen:
    command = [sys.executable]
    if not getattr(sys, "frozen", False):
        command += ["-Esu", str(Path(__file__).resolve().parents[2] / "desktop.py")]
    command.append(mode)
    platform = {"PATH", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "LD_LIBRARY_PATH"}
    env = {k: v for k, v in os.environ.items() if k.upper() in platform or k.startswith("_PYI_")}
    return subprocess.Popen(
        command, env={**env, **resources}, close_fds=True,
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
