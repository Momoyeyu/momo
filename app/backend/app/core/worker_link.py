"""Desktop worker channels multiplexed over the application's private bridge.

The bridge reader only routes packets. Plugin event callbacks run on their own
reader thread, so they can issue further requests without blocking the bridge.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Callable
import json
import threading
from typing import Literal
import uuid

from . import runtime_link

Worker = Literal["pi", "plugin"]
PI_REQUEST_BYTES = 48 * 1024 * 1024
_REQUEST_LIMITS = {"pi": PI_REQUEST_BYTES, "plugin": 20 * 1024 * 1024}
_MAX_QUEUE_BYTES = 64 * 1024 * 1024
_MAX_PACKETS = 4096
_lock = threading.Lock()
_send: Callable[[dict], None] | None = None
_channels: dict[str, Channel] = {}


def _wrapper_size(worker: Worker, op: str) -> int:
    # Both sides use compact JSON with a fixed-width channel id. Account for
    # the envelope once, without serializing multi-megabyte media twice.
    frame = {"type": "worker", "worker": worker, "channel": "0" * 32, "op": op, "packet": {}}
    return len(json.dumps(frame, separators=(",", ":"))) - len("{}")


_SEND_OVERHEAD = {worker: _wrapper_size(worker, "send") for worker in _REQUEST_LIMITS}
_REPLY_OVERHEAD = {worker: _wrapper_size(worker, "packet") for worker in _REQUEST_LIMITS}


def check_request_size(frame: dict, wire_size: int) -> None:
    """Keep the existing Pi and plugin limits on the multiplexed desktop wire."""
    worker = frame["worker"]
    if frame["op"] == "send" and wire_size > _REQUEST_LIMITS[worker] + _SEND_OVERHEAD[worker]:
        raise ValueError("Worker request exceeds its transport limit")


class Channel:
    def __init__(self, worker: Worker, sender: Callable[[dict], None]):
        self.worker = worker
        self.id = uuid.uuid4().hex
        self._send = sender
        self._condition = threading.Condition()
        self._packets = deque()
        self._bytes = 0
        self.closed = False
        self._retired = False

    def _write(self, op: str, **fields):
        self._send({"type": "worker", "worker": self.worker, "channel": self.id, "op": op, **fields})

    def send(self, packet: dict):
        if self.closed:
            raise ConnectionError("Worker channel closed")
        self._write("send", packet=packet)

    def _deliver(self, packet, size):
        with self._condition:
            if self.closed:
                return
            if self._bytes + size > _MAX_QUEUE_BYTES or len(self._packets) >= _MAX_PACKETS:
                self.closed = True
                self._packets.clear()
                self._bytes = 0
            else:
                self._packets.append((packet, size))
                self._bytes += size
            self._condition.notify()

    def packets(self):
        while True:
            with self._condition:
                self._condition.wait_for(lambda: self._packets or self.closed)
                if not self._packets:
                    return
                packet, size = self._packets.popleft()
                self._bytes -= size
            yield packet, size

    def _finish(self, *, retired=False):
        with self._condition:
            self.closed = True
            self._retired |= retired
            self._condition.notify_all()

    def wait_for_exit(self, timeout: float) -> bool:
        """Local teardown and bridge loss are not proof of a worker exit."""
        with self._condition:
            self._condition.wait_for(lambda: self.closed, timeout)
            return self._retired

    def close(self):
        with _lock:
            registered = _channels.pop(self.id, None)
        self._finish()
        if registered:
            try:
                self._write("close")
            except (OSError, ValueError):
                pass


def install(send: Callable[[dict], None]):
    global _send
    with _lock:
        if _send is not None:
            raise RuntimeError("Desktop worker bridge already installed")
        _send = send


def open_channel(worker: Worker, *, probe: bool = False) -> Channel | None:
    """Only the standalone HTTP adapter needs to launch separate Node processes."""
    with _lock:
        if _send is None:
            if runtime_link.managed():
                raise ConnectionError("Desktop worker transport unavailable")
            return None
        channel = Channel(worker, _send)
        _channels[channel.id] = channel
    try:
        if probe:
            channel._write("open", purpose="probe")
        else:
            channel._write("open")
    except Exception:
        channel.close()
        raise
    return channel


def receive(frame: dict, *, wire_size: int | None = None):
    channel_id = frame.get("channel")
    if frame.get("type") != "worker" or not isinstance(channel_id, str):
        return
    with _lock:
        channel = _channels.get(channel_id)
        if not channel or channel.worker != frame.get("worker"):
            return
        if frame.get("op") == "closed":
            _channels.pop(channel_id)
            channel._finish(retired=frame.get("retired") is True)
            return
    packet = frame.get("packet")
    if frame.get("op") == "packet" and isinstance(packet, dict):
        size = (
            max(1, wire_size - _REPLY_OVERHEAD[channel.worker])
            if wire_size is not None
            else len(json.dumps(packet).encode())
        )
        channel._deliver(packet, size)


def shutdown():
    global _send
    with _lock:
        _send = None
        for channel in _channels.values():
            channel._finish()
        _channels.clear()
