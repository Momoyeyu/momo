"""On-demand media decoder. Keep native imports off the interpreter owning the heartbeat."""

from __future__ import annotations

import atexit
import json
import subprocess
import threading

from .child_process import launch

RATE = 16000
MAX_PCM = 120 * RATE * 2
MAX_BYTES = 10 * 1024 * 1024
MAX_HEADER = 1024
# The codec has no account or command authority. This bounds local work
# only. The existing lease, epoch and permissions are checked after it.
_DECODE_TIMEOUT = 45


def read_frame(pipe, maximum):
    header = pipe.readline(MAX_HEADER + 1)
    if not header:
        raise EOFError
    if len(header) > MAX_HEADER or not header.endswith(b"\n"):
        raise ValueError("Invalid media header")
    fields = json.loads(header)
    if not isinstance(fields, dict):
        raise ValueError("Invalid media fields")
    size = fields.pop("size", None)
    if type(size) is not int or not 0 <= size <= maximum:
        raise ValueError("Invalid media size")
    data = pipe.read(size)
    if len(data) != size:
        raise ValueError("Incomplete media body")
    return fields, data


def write_frame(pipe, fields, data):
    header = json.dumps({**fields, "size": len(data)}, allow_nan=False).encode() + b"\n"
    if len(header) > MAX_HEADER:
        raise ValueError("Invalid media header")
    pipe.write(header)
    pipe.write(data)
    pipe.flush()


def _valid_result(op, fields, body):
    # Treat a corrupt or partial reply like an interrupted read. Do not
    # turn invalid metadata into a native video send or an invented receipt.
    if "error" in fields:
        return fields == {"error": "UNREADABLE"} and not body
    if op == "mp4_type":
        return not body and fields.get("mime") in (None, "video/mp4", "audio/mp4") and "mime" in fields
    if op not in ("cover", "legacy_cover", "sample"):
        return not fields and len(body) % 2 == 0 and (bool(body) or op == "video_speech")
    duration = fields.get("duration")
    if type(duration) not in (int, float) or not 0 < duration <= 86400:
        return False
    if op == "sample":
        times = fields.get("sampleSeconds")
        return (body.startswith(b"\xff\xd8") and isinstance(times, list) and 1 <= len(times) <= 3
                and all(type(t) in (int, float) and 0 <= t <= duration + 0.11 for t in times))
    signature = b"\x89PNG\r\n\x1a\n" if op == "cover" else b"\xff\xd8"
    return body.startswith(signature) and all(
        type(fields.get(k)) is int and 0 < fields[k] <= 8192 for k in ("width", "height")
    )


class Decoder:
    """Serialize each request and its binary response. Never replay a failed request."""

    def __init__(self):
        self._exchange = threading.Lock()
        self._state = threading.Lock()
        self._child: subprocess.Popen | None = None
        self._pending = None
        self.closed = False

    def _interrupt(self, ticket):
        with self._state:
            if self._pending is ticket and self._child is not None:
                self._pending = None
                self._child.kill()

    def _retire(self):
        # Called only by the exchange owner. Kill first so a buffered input
        # cannot block behind a full pipe during process shutdown.
        with self._state:
            child, self._child = self._child, None
            self._pending = None
        if child is not None:
            child.kill()
            child.wait()
            try:
                child.stdin.close()
            except OSError:
                pass
            child.stdout.close()

    def close(self):
        with self._state:
            self.closed = True
            if self._child is not None:
                self._child.kill()
        with self._exchange:
            self._retire()

    def read(self, op: str, data: bytes):
        if not 0 < len(data) <= MAX_BYTES:
            raise ValueError("Invalid QQ media size")
        with self._exchange:
            ticket = object()
            timer = threading.Timer(_DECODE_TIMEOUT, self._interrupt, args=(ticket,))
            timer.daemon = True
            try:
                if self._child is not None and self._child.poll() is not None:
                    self._retire()
                with self._state:
                    if self.closed:
                        raise ValueError("Media decoder closed")
                    if self._child is None:
                        self._child = launch("--qq-media-stdio")
                    child = self._child
                    self._pending = ticket
                timer.start()
                write_frame(child.stdin, {"op": op}, data)
                fields, body = read_frame(child.stdout, MAX_PCM)
                if not _valid_result(op, fields, body):
                    raise ValueError("Unexpected media response")
                with self._state:
                    if self.closed or self._pending is not ticket:
                        raise ValueError("Media decode interrupted")
                    self._pending = None
            except (OSError, EOFError, ValueError, OverflowError, RecursionError, RuntimeError) as error:
                self._retire()
                raise ValueError("QQ media decoder unavailable") from error
            finally:
                timer.cancel()
            if "error" in fields:
                raise ValueError("Cannot decode this QQ media")
            return fields, body


_decoder = Decoder()


def read(op: str, data: bytes):
    return _decoder.read(op, data)


def start():
    global _decoder
    if _decoder.closed:
        _decoder = Decoder()


def shutdown():
    _decoder.close()


atexit.register(shutdown)
