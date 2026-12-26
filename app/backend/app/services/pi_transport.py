"""Scoped Pi sessions over the desktop worker bridge or standalone stdio.

The reader only routes frames. All domain callbacks stay on the request's thread
under its current audience, generation and coordinator lease.
"""
from __future__ import annotations

import atexit
from contextlib import contextmanager
import copy
import json
import os
from pathlib import Path
from collections import deque
import shutil
import subprocess
import sys
import threading
import time
import math
import uuid

from ..core import worker_link
from ..contracts.errors import LlmError

_MAX_FRAME = worker_link.PI_REQUEST_BYTES
_EOF = object()


class _Mailbox:
    """Bound memory even if an SSE consumer stops pulling mid-stream."""
    def __init__(self):
        self._items = deque()
        self._condition = threading.Condition()
        self._bytes = 0
        self._closed = False

    def put(self, frame, wire_size):
        with self._condition:
            if self._closed:
                return
            if self._bytes + wire_size > _MAX_FRAME or len(self._items) >= 4096:
                self._items.clear()
                self._closed = True
            else:
                self._items.append((frame, wire_size))
                self._bytes += wire_size
            self._condition.notify()

    def close(self):
        with self._condition:
            self._closed = True
            self._condition.notify()

    def get(self, timeout=.1):
        with self._condition:
            if not self._items and not self._closed:
                self._condition.wait(timeout)
            if self._items:
                frame, size = self._items.popleft()
                self._bytes -= size
                return frame
            return _EOF if self._closed else None


class HarnessDisconnected(LlmError):
    """A lost executor cannot prove whether a pending side effect was submitted."""


class DialogueWire:
    """Reuse only exact, per-run inputs after the ordinary domain preflight.

    A peer that does not explicitly negotiate v2 still gets the full projection.
    Media, tool results and edited history always take the normal message path.
    """
    def __init__(self, start):
        rows = start["messages"]
        plain = all(row.keys() == {"role", "content"} and isinstance(row["content"], str) for row in rows)
        self.start = {
            **start, "dialogueWire": 2, "plainTextStart": plain,
            "messages": [dict(row) for row in rows] if plain else rows,
            "tools": copy.deepcopy(start["tools"]),
            "bindings": dict(start["bindings"]),
            "readOnlyTools": list(start["readOnlyTools"]),
            "config": dict(start["config"]),
        }
        self._first = True

    def prepare(self, request, project):
        first, self._first = self._first, False
        if request.get("dialogueWire") != 2:
            return project(request)

        same_input = request.get("initialMessages") is True
        if same_input:
            if (not first or not self.start["plainTextStart"] or request.get("round") != 0
                    or request.get("folded") or "messages" in request):
                raise LlmError("Unexpected Pi projection reference")
            request = {**request, "messages": self.start["messages"]}

        # The response can change for clock, compaction, settings, scoped
        # images, tool withdrawals or newly admitted result readers.
        result = project(request)
        if "messages" not in result or "tools" not in result:
            return result
        response = dict(result)
        if same_input and result["messages"] == self.start["messages"]:
            del response["messages"]
            response["initialMessages"] = True
        catalog = ("tools", "bindings", "readOnlyTools")
        if all(result.get(key) == self.start.get(key) for key in catalog):
            for key in catalog:
                response.pop(key, None)
            response["initialCatalog"] = True
        if result.get("config") == self.start.get("config"):
            response.pop("config", None)
        return response


def callback_model() -> bool:
    """Dependency injection point for a scripted provider in isolated tests."""
    return False


class _Connection:
    def __init__(self):
        self.channel = worker_link.open_channel("pi")
        self.process = None if self.channel else self._start_stdio()
        self._lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._queues = {}
        self.closed = False
        self._reader = threading.Thread(target=self._read, name='pi-harness-output', daemon=True)
        self._reader.start()

    @staticmethod
    def _start_stdio():
        entry = Path(os.environ.get('MOMO_HARNESS_ENTRY') or
                     Path(__file__).resolve().parents[3] / 'harness' / 'dist' / 'cli.mjs')
        node = os.environ.get('MOMO_NODE') or (None if getattr(sys, 'frozen', False) else shutil.which('node'))
        if not node or not entry.is_file():
            raise LlmError('Bundled Pi harness is unavailable')
        env = {key: os.environ[key] for key in ('PATH', 'SystemRoot', 'TMPDIR', 'TMP', 'TEMP', 'LANG',
                                                 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS')
               if key in os.environ}
        return subprocess.Popen([node, str(entry)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env=env, bufsize=-1)

    def _packets(self):
        if self.channel is not None:
            yield from self.channel.packets()
        else:
            with self.process.stdout as stream:
                while line := stream.readline(_MAX_FRAME + 1):
                    if len(line) > _MAX_FRAME:
                        break
                    yield json.loads(line), len(line)

    def _read(self):
        try:
            for frame, size in self._packets():
                if not isinstance(frame, dict) or size > _MAX_FRAME:
                    break
                with self._lock:
                    dest = self._queues.get(frame.get("runId"))
                if dest is not None:
                    dest.put(frame, size)
        except (ValueError, OSError):
            pass
        finally:
            with self._lock:
                self.closed = True
                for dest in self._queues.values():
                    dest.close()
            if self.channel is not None:
                self.channel.close()

    def open(self, run_id):
        dest = _Mailbox()
        with self._lock:
            if self.closed:
                raise HarnessDisconnected('Pi harness disconnected')
            self._queues[run_id] = dest
        return dest

    def forget(self, run_id):
        with self._lock:
            self._queues.pop(run_id, None)

    def send(self, payload):
        if self.channel is not None:
            try:
                self.channel.send(payload)
            except ValueError as error:
                raise LlmError("Pi request exceeds its transport limit") from error
            except OSError as error:
                raise HarnessDisconnected("Pi harness disconnected") from error
            return
        wire = json.dumps(payload, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode() + b'\n'
        if len(wire) > _MAX_FRAME:
            raise LlmError('Pi request exceeds its transport limit')
        try:
            with self._write_lock:
                if self.process.poll() is not None:
                    raise HarnessDisconnected('Pi harness disconnected')
                self.process.stdin.write(wire)
                self.process.stdin.flush()
        except (OSError, ValueError) as error:
            raise HarnessDisconnected('Pi harness disconnected') from error

    def available(self):
        if self.closed:
            return False
        return not self.channel.closed if self.channel is not None else self.process.poll() is None

    def close(self):
        if self.channel is not None:
            self.channel.close()
            return
        try:
            self.process.terminate()
            self.process.wait(timeout=2)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        finally:
            try:
                self.process.stdin.close()
            except (OSError, ValueError):
                pass


_lock = threading.Lock()
_connection = None


def shutdown():
    global _connection
    with _lock:
        conn, _connection = _connection, None
    if conn:
        conn.close()


atexit.register(shutdown)


def _connect():
    global _connection
    with _lock:
        if _connection is None or not _connection.available():
            if _connection is not None:
                _connection.close()
            try:
                _connection = _Connection()
            except OSError as error:
                raise LlmError('Unable to start bundled Pi harness') from error
        return _connection


def prewarm():
    """Start the private worker during Chat entry, without opening a model session."""
    try:
        # The first turn reuses this channel, including a pending stdio startup.
        _connect()
    except LlmError:
        # A missing worker may recover before the first foreground request.
        # Only that request should report a service failure to the player.
        pass


class Run:
    def __init__(self, conn, run_id, dest):
        self.conn = conn
        self.id = run_id
        self.dest = dest
        self.finished = False

    def send(self, kind, **fields):
        self.conn.send({'type': kind, 'runId': self.id, **fields})

    def packets(self, cancelled):
        while not cancelled():
            frame = self.dest.get()
            if frame is None:
                continue
            if frame is _EOF:
                raise HarnessDisconnected('Pi harness disconnected')
            if frame['type'] in ('done', 'fatal'):
                self.finished = True
            if frame['type'] == 'fatal':
                raise LlmError(str(frame.get('error') or 'Pi run failed')[:512])
            yield frame
            if self.finished:
                return


@contextmanager
def _run():
    """Own a unique mailbox for either a foreground turn or a completion."""
    conn = _connect()
    run_id = uuid.uuid4().hex
    run = Run(conn, run_id, conn.open(run_id))
    try:
        yield run
    finally:
        try:
            if not run.finished:
                run.send('abort')
        except LlmError:
            pass
        finally:
            conn.forget(run_id)


@contextmanager
def session(params):
    with _run() as run:
        run.send('start', id=run.id, params={**params, 'eventMode': 'dialogue'})
        yield run


def complete(config, payload, timeout, *, return_reasoning=False, cancelled=None):
    """One provider request, no agent run, persistent entries or tool executor."""
    if not math.isfinite(timeout) or timeout <= 0:
        raise LlmError('llm timeout')
    deadline = time.monotonic() + timeout
    with _run() as run:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise LlmError('llm timeout')
        if cancelled and cancelled():
            raise LlmError('llm cancelled')
        run.send('complete', id=run.id, params={
            'config':config, 'payload':payload, 'timeoutMs':remaining * 1000,
            'returnReasoning':return_reasoning,
        })
        while time.monotonic() < deadline:
            if cancelled and cancelled():
                raise LlmError('llm cancelled')
            frame = run.dest.get(.02) if cancelled else run.dest.get()
            if frame is _EOF:
                raise HarnessDisconnected('Pi harness disconnected')
            if frame is None:
                continue
            if frame['type'] == 'fatal':
                run.finished = True
                raise LlmError(str(frame.get('error') or 'llm unreachable')[:512])
            if frame['type'] == 'done' and isinstance(frame.get('result'), dict):
                run.finished = True
                return frame['result']
            raise LlmError('Unexpected provider response')
        raise LlmError('llm timeout')
