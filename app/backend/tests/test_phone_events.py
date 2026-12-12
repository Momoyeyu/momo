"""The event stream is a cursor, never a second copy of the private inbox."""

import asyncio
import json

import pytest

from app.api.phone import phone_changes
from app.core import db, runtime_link
from app.services import dialogue_input, phone, phone_events, vision
from app.services.coordinator import Coordinator, CoordinationError


@pytest.fixture
def publications(monkeypatch):
    published = []

    def publish(topic, event):
        assert topic == "phone.changed"
        assert set(event) == {"streamId", "revision", "kind"}
        assert event == {**phone_events.version(), "kind": event["kind"]}
        assert not db.conn().in_transaction
        published.append(event["kind"])

    monkeypatch.setattr(runtime_link, "publish", publish)
    return published


def test_cursor_covers_commits_while_a_subscriber_is_connecting():
    async def check():
        response = await phone_changes()
        assert response.media_type == "text/event-stream"
        assert response.headers["cache-control"] == "no-store"
        stream = response.body_iterator
        first = json.loads((await anext(stream)).removeprefix("data: "))
        assert first == {**phone_events.version(), "kind": "reset"}
        # Simulate the slow browser still rendering the preceding frame.
        phone_events.changed("activity")
        phone_events.changed("conversation")
        latest = json.loads((await asyncio.wait_for(anext(stream), 1)).removeprefix("data: "))
        assert latest == {**first, "kind": "conversation", "revision": first["revision"] + 2}
        await stream.aclose()
        # A reconnect reports even a missed final change with no new traffic.
        stream = (await phone_changes()).body_iterator
        assert json.loads((await anext(stream)).removeprefix("data: ")) == phone_events.current()
        await stream.aclose()

    asyncio.run(check())


def test_background_commit_wakes_all_readers_and_disconnect_cleans_up():
    async def check():
        cursor = phone_events.version()["revision"]
        first, second, closing = (
            asyncio.create_task(phone_events.next_change(cursor)) for _ in range(3)
        )
        await asyncio.sleep(0)
        closing.cancel()
        with pytest.raises(asyncio.CancelledError):
            await closing
        assert len(phone_events._waiters) == 2
        await asyncio.to_thread(phone_events.changed, "delivery")
        for reader in (first, second):
            assert await asyncio.wait_for(reader, 1) == {**phone_events.version(), "kind": "delivery"}
        assert not phone_events._waiters

    asyncio.run(check())


def test_only_committed_new_messages_and_status_changes_notify_the_phone(publications):
    core = Coordinator()
    row = core.enqueue("qq", "test", "message", "private text", self_id="10001", peer_id="20001")
    core.enqueue("qq", "test", "message", "redelivery", self_id="10001", peer_id="20001")
    local = core.enqueue("meeting", "local", "message", "local input")
    core.inbox_status(local["id"], "completed")
    assert publications == ["message"]
    core.inbox_status(row["id"], "processing")
    core.inbox_status(row["id"], "processing")
    assert publications == ["message", "conversation"]
    core.active = row["run_id"]
    core.activity = {"source": "qq", "runId": row["run_id"]}
    core.set_phone_draft("other", 0, "not this conversation", "typing")
    core.set_phone_draft(core.active, 0, "sensitive draft", "typing")
    core.set_phone_draft(core.active, 0, "sensitive draft", "typing")
    core.set_phone_draft(core.active, 0, "sensitive draft", "sending")
    assert publications == ["message", "conversation", "typing", "typing"]
    with db.tx() as conn:
        conn.execute("INSERT INTO outbox VALUES(?,?,?,?,?,?,?)", (
            "sent", row["run_id"], 1, "pending", '{"method":"channels.action","action":"message.send"}', None, "t",
        ))
    for status in ("completed", "completed", "started"):
        core.record_receipt({"commandId": "sent", "runId": row["run_id"], "status": status})
    assert publications.count("delivery") == 1


def test_attachment_availability_changes_independently_of_model_output(publications, monkeypatch):
    core = Coordinator()
    row = core.enqueue("qq", "test", "message", "", self_id="10001", peer_id="20001",
                       attachments=[{"kind": "image", "elementId": "image"}])
    monkeypatch.setattr(vision, "check_media_scope", lambda *_: None)
    dialogue_input.store_voice(row, "clip", b"pcm")
    dialogue_input.store_voice(row, "clip", b"pcm")
    assert publications == ["message", "conversation"]
    monkeypatch.setattr(vision, "store", lambda *_, **kwargs: {"id": "saved"})
    monkeypatch.setattr(vision, "bind", lambda *_: None)
    assert vision.qq_images(row, lambda _: {"result": {"dataBase64": "aQ=="}}) == ["saved"]
    assert publications == ["message", "conversation", "conversation"]


def test_a_commit_during_projection_is_not_claimed_by_its_snapshot(monkeypatch):
    before = phone_events.version()

    def read(*_):
        phone_events.changed("conversation")
        return {"accountKey": "", "apps": [], "pending": 0, "activity": None}

    monkeypatch.setattr(phone, "_providers", {"momo-qq": read})
    snapshot = phone.snapshot()
    assert snapshot["streamId"] == before["streamId"]
    assert snapshot["revision"] == before["revision"] < phone_events.version()["revision"]


def test_missed_native_notification_is_repaired_by_authenticated_heartbeat(monkeypatch):
    def offline(*_):
        raise OSError("Disconnected")

    monkeypatch.setattr(runtime_link, "publish", offline)
    core = Coordinator()
    core.owner = {"clientId": "client", "leaseId": "lease", "expiresAt": float("inf")}
    before = core.heartbeat("client", "lease")["phoneVersion"]
    row = core.enqueue("qq", "test", "message", "private text", self_id="10001", peer_id="20001")
    assert row["acceptedNew"]
    assert core.heartbeat("client", "lease")["phoneVersion"] == {
        "streamId": before["streamId"], "revision": before["revision"] + 1,
    }


def test_only_a_new_presentation_capability_invalidates_attention(publications):
    core = Coordinator()
    core.started = True
    core.active = "turn"
    core.owner = {"clientId": "client", "leaseId": "lease", "expiresAt": float("inf")}
    first = core.present("turn", 1)
    assert first and core.present("turn", 1) == first
    assert publications == ["attention"]


@pytest.mark.parametrize("grant_fails", [False, True])
def test_attention_recovery_publishes_only_its_final_state(publications, monkeypatch, grant_fails):
    core = Coordinator()
    core.owner = {"clientId": "client", "leaseId": "lease", "expiresAt": float("inf")}
    core.mode = "paused"
    monkeypatch.setattr(core, "_revoke", lambda _: None)

    def grant():
        if grant_fails:
            raise CoordinationError("Executor unavailable")

    monkeypatch.setattr(core, "_grant", grant)
    if grant_fails:
        with pytest.raises(CoordinationError):
            core.recover_attention()
        assert core.snapshot()["activation"] == "fault"
    else:
        assert core.recover_attention()["activation"] == "active"
    assert publications == ["attention"]
