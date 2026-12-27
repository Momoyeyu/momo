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
_expiry_timer = None
_TTL = 15


def _prune(now):
    for rid, frame in list(_pending.items()):
        if frame[0] <= now:
            del _pending[rid]


def _schedule(delay):
    global _expiry_timer
    timer = threading.Timer(delay, _expire)
    timer.daemon = True
    try:
        timer.start()
    except RuntimeError:
        # Do not retain private frames without a cleanup path.
        _pending.clear()
        raise
    _expiry_timer = timer


def _expire():
    global _expiry_timer
    with _lock:
        _expiry_timer = None
        now = time.monotonic()
        _prune(now)
        if _pending:
            _schedule(min(frame[0] for frame in _pending.values()) - now)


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
    with _lock:
        now = time.monotonic()
        _prune(now)
        if len(_pending) >= 8 and rid not in _pending:
            raise ValueError("Observation capacity")
        # All frames have the same TTL. An existing wakeup can only be
        # earlier than the new deadline. Never attach a thread to each frame.
        if _expiry_timer is None:
            _schedule(_TTL)
        _pending[rid] = (now + _TTL, data, w, h, validate, object())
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
