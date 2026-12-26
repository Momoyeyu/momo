"""Lazy local E5 client shared by search and background indexing.

Tokenizer construction can hold the GIL longer than the plugin watchdog.
A separate interpreter keeps the meeting responsive even on a cold start.
"""
from __future__ import annotations

import atexit
from concurrent.futures import ThreadPoolExecutor
from contextlib import suppress
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
from typing import Any

from .e5 import DIMENSION, ERRORS, MAX_REQUEST, MODEL_ID

_COLD_TIMEOUT = 45
_WARM_TIMEOUT = 8
_RETRY_DELAY = 5
_MAX_REPLY = 32 * 1024


def resource_dir() -> Path:
    root = Path(os.environ.get("MOMO_RESOURCES_DIR", str(Path(__file__).resolve().parents[2] / "resources")))
    return root / "embedding" / "multilingual-e5-small"


def _launch(root: Path) -> subprocess.Popen:
    args = [sys.executable]
    if not getattr(sys, "frozen", False):
        args += ["-Esu", str(Path(__file__).resolve().parents[2] / "desktop.py")]
    args.append("--embed-stdio")
    # Neither profile access nor the desktop bridge credential belongs here.
    platform = {"PATH", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "LD_LIBRARY_PATH"}
    env = {k: v for k, v in os.environ.items() if k.upper() in platform or k.startswith("_PYI_")}
    env["MOMO_E5_DIR"] = str(root.resolve())
    return subprocess.Popen(
        args, env=env, close_fds=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )


def _exchange(child: subprocess.Popen, request: bytes) -> list[float]:
    child.stdin.write(request)
    child.stdin.flush()
    reply = child.stdout.readline(_MAX_REPLY + 1)
    if len(reply) > _MAX_REPLY or not reply.endswith(b"\n"):
        raise ValueError
    result = json.loads(reply)
    if isinstance(result, str) and result in ERRORS:
        raise ValueError(result)
    if (not isinstance(result, list) or len(result) != DIMENSION or
            not all(type(x) in (float, int) and math.isfinite(x) for x in result) or
            not math.isclose(sum(x * x for x in result), 1.0, abs_tol=1e-5)):
        raise ValueError
    return result


class EmbeddingWorker:
    def __init__(self):
        # Admit only one request at a time, even while the child is starting.
        # A single reusable pipe thread lets the caller bound writes and reads.
        self._requests = threading.Lock()
        self._pipe = ThreadPoolExecutor(max_workers=1, thread_name_prefix="e5-pipe")
        self._lifecycle = threading.Lock()
        self._child: subprocess.Popen | None = None
        self._root: Path | None = None
        self._retry_at = 0.0
        self.closed = False
        self.error: str | None = None
        self.loaded = False

    def _discard(self):
        child, self._child = self._child, None
        self.loaded = False
        if child is not None:
            child.kill()
            child.wait()
            # Closing a buffered input after an interrupted write may flush it.
            with suppress(BrokenPipeError):
                child.stdin.close()
            child.stdout.close()

    def close(self):
        # Do not wait behind the tokenizer or a full pipe during shutdown.
        with self._lifecycle:
            self.closed = True
            if self._child is not None:
                self._child.kill()
        with self._requests:
            self._discard()
            self._pipe.shutdown()

    def state(self, root: Path) -> tuple[bool, str | None]:
        child = self._child
        if root != self._root or self.closed:
            return False, None
        return self.loaded and child is not None and child.poll() is None, self.error

    def encode(self, root: Path, request: bytes) -> list[float] | None:
        with self._requests:
            try:
                with self._lifecycle:
                    if self.closed or not (root / "manifest.json").is_file():
                        return None
                    if root != self._root:
                        self._discard()
                        self._root, self._retry_at, self.error = root, 0.0, None
                    if time.monotonic() < self._retry_at:
                        return None
                    if self._child is None or self._child.poll() is not None:
                        self._discard()
                        self._child = _launch(root)
                    result = self._pipe.submit(_exchange, self._child, request)
                vector = result.result(timeout=_WARM_TIMEOUT if self.loaded else _COLD_TIMEOUT)
                self.loaded, self.error = True, None
                return vector
            except (OSError, ValueError, OverflowError, RecursionError, RuntimeError) as exc:
                with self._lifecycle:
                    self._discard()
                    self.error = ERRORS.get(str(exc), "Local embedding worker unavailable")
                    self._retry_at = time.monotonic() + _RETRY_DELAY
                return None


_worker = EmbeddingWorker()


def start() -> None:
    global _worker
    if _worker.closed:
        _worker = EmbeddingWorker()


def shutdown() -> None:
    _worker.close()


atexit.register(shutdown)


def status() -> dict[str, Any]:
    """No imports, checksums, process startup or waiting for an active request."""
    root = resource_dir()
    names = ("model_quantized.onnx", "tokenizer.json", "manifest.json", "LICENSE")
    missing = [name for name in names if not (root / name).is_file()]
    loaded, error = _worker.state(root)
    return {"state": "missing" if missing else ("error" if error else ("loaded" if loaded else "ready")),
            "model": MODEL_ID, "dimension": DIMENSION, "bundled": True, "missing": missing, "error": error}


def embed(text: str, cfg: dict[str, Any] | None = None) -> list[float] | None:
    """Only the role crosses the pipe with the text. Failure leaves lexical recall usable."""
    if not text or len(text) > MAX_REQUEST or not text.strip():
        return None
    role = "passage" if (cfg or {}).get("role") == "passage" else "query"
    try:
        request = json.dumps([role, text], ensure_ascii=False).encode("utf-8") + b"\n"
    except UnicodeEncodeError:
        return None
    if len(request) > MAX_REQUEST:
        return None
    return _worker.encode(resource_dir(), request)
