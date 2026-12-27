"""One-use screen captures. The source revalidates authority again before projection."""

from contextlib import contextmanager
from contextvars import ContextVar
import threading
import time

from .run_context import current_run
from . import checkpoint
from . import vision

_capture_edge = ContextVar("computer_capture_edge", default=1536)
_pending = {}
_lock = threading.RLock()


def discard(run_id):
    """A suspended turn may be closed from a different request context."""
    with _lock:
        _pending.pop(run_id, None)


def require_local(runtime, *, allow_focus=False):
    # interrupt_hold reserves attention for this local run; it only blocks phone work.
    rid = current_run.get()
    activity = runtime.activity or {}
    if (
        not rid
        or not runtime.started
        or not runtime.valid_run(rid)
        or activity.get("runId") != rid
        or activity.get("source") != "meeting"
        or checkpoint.audience() != "owner"
        or (runtime.focus and not allow_focus)
        or runtime.restoring
    ):
        raise ValueError("Local active owner run required")
    return rid


class CaptureGuard:
    """Keep local checks cheap. Only cross the OS boundary to capture or publish."""

    def __init__(self, local, system):
        self.local = local
        self.system = system

    def __call__(self, *, publish=False):
        self.local()
        if publish:
            self.system()
            # The player can leave or change the blocklist during the OS probe.
            self.local()


def stage(rid, raw, validate):
    validate()
    data, w, h, _ = vision.normalize(raw, max_edge=_capture_edge.get())
    token = object()
    with _lock:
        # Only one latest observation per run, never persistent image/history storage.
        for key, value in list(_pending.items()):
            if value[0] < time.monotonic():
                _pending.pop(key, None)
        if len(_pending) >= 8 and rid not in _pending:
            raise ValueError("Observation capacity")
        _pending[rid] = (time.monotonic() + 15, data, w, h, validate, token)

    def expire():
        with _lock:
            if rid in _pending and _pending[rid][-1] is token:
                _pending.pop(rid, None)

    timer = threading.Timer(15, expire)
    timer.daemon = True
    timer.start()
    return {"width": w, "height": h}


@contextmanager
def capture_scope(max_edge):
    if max_edge not in (1536, 1024, 512):
        raise ValueError("Invalid observation resolution")
    token = _capture_edge.set(max_edge)
    try:
        yield
    finally:
        _capture_edge.reset(token)
