"""An idle worker sleeps until ingress, presentation changes, or lease expiry."""

import threading
import time

from app.services import delivery_ledger, intro
from app.services.coordinator import Coordinator


def test_inbox_wakes_on_ingress_without_fixed_interval_queries(monkeypatch):
    session = Coordinator()
    session.schema()
    session.mode = "meeting"
    session.owner = {"leaseId": "current", "clientId": "player", "expiresAt": time.monotonic() + 60}
    first_read = threading.Event()
    reads = []
    result = []
    next_row = delivery_ledger.next_queued
    monkeypatch.setattr(intro, "restricted", lambda: False)

    def read():
        reads.append(1)
        first_read.set()
        return next_row()

    monkeypatch.setattr(delivery_ledger, "next_queued", read)
    waiter = threading.Thread(target=lambda: result.append(session._next_channel_turn()))
    waiter.start()
    try:
        assert first_read.wait(2)
        time.sleep(0.18)
        assert len(reads) == 1
        session.enqueue("virtual", "fixture", "message", "hi")
        waiter.join(2)
        assert not waiter.is_alive()
        assert result[0]["external_id"] == "message"
        assert len(reads) == 2
    finally:
        session.stop_inbox()
        waiter.join(2)


def test_turn_generation_failure_does_not_strand_attention(monkeypatch):
    import pytest
    from app.services import checkpoint

    session = Coordinator()
    with monkeypatch.context() as local:

        def unavailable():
            raise OSError("snapshot unavailable")

        local.setattr(checkpoint, "generation", unavailable)
        with pytest.raises(OSError):
            with session.run("failed"):
                pytest.fail("A missing generation cannot be admitted")
    assert not session.queue and session.active is None
    with session.run("recovered"):
        assert session.active == "recovered"
    assert not session.queue and session.agenda.head is None
