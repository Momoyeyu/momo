"""Length-prefixed application messages with a separate binary payload."""

from __future__ import annotations

import io
import json
import os
import struct
import sys
import threading
from typing import BinaryIO

from ..core import worker_link

PREFIX = struct.Struct(">II")
MAX_HEADER = 64 * 1024 * 1024
CHUNK_SIZE = 256 * 1024


class Pipe:
    def __init__(self, reader: BinaryIO, writer: BinaryIO):
        self.reader = reader
        self.writer = writer
        self._write_lock = threading.Lock()

    @classmethod
    def stdio(cls):
        # Keep library diagnostics out of the RPC stream, even for native extensions.
        output = os.dup(sys.stdout.fileno())
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        return cls(io.FileIO(os.dup(sys.stdin.fileno()), "rb"), os.fdopen(output, "wb"))

    def _read(self, size: int) -> bytes:
        data = bytearray(size)
        view = memoryview(data)
        while view:
            received = self.reader.readinto(view)
            if not received:
                raise EOFError
            view = view[received:]
        return bytes(data)

    def read(self):
        size, binary_size = PREFIX.unpack(self._read(PREFIX.size))
        if not 0 < size <= MAX_HEADER or binary_size > CHUNK_SIZE:
            raise ValueError("Invalid core frame")
        frame = json.loads(self._read(size))
        if not isinstance(frame, dict):
            raise ValueError("Invalid core header")
        return frame, self._read(binary_size), size

    def send(self, frame: dict, data: bytes = b""):
        header = json.dumps(frame, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        if frame.get("type") == "worker":
            worker_link.check_request_size(frame, len(header))
        if len(header) > MAX_HEADER or len(data) > CHUNK_SIZE:
            raise ValueError("Worker frame exceeds transport limit")
        with self._write_lock:
            self.writer.write(PREFIX.pack(len(header), len(data)))
            self.writer.write(header)
            if data:
                self.writer.write(data)
            self.writer.flush()
