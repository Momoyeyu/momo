"""Local replay must have a positive, durable local origin even for a known event ID."""
import time

import pytest
from fastapi.testclient import TestClient

from app.core import db, state
from app.main import app
from app.services import checkpoint, coordinator, delivery_ledger
from test_continuous_life import legacy

LEASE = {"clientId": "client-one", "leaseId": "local-only-lease"}


def visible(source="meeting"):
    gen = checkpoint.generation()
    assert checkpoint.begin_turn("question", gen, "now", source=source, run_id="r")
    assert checkpoint.append_sentence("full answer", gen, "now")
    checkpoint.finish_turn(gen, "now")
    assert checkpoint.acknowledge("r", "full", gen)
    return db.query("SELECT event_id FROM messages WHERE run_id='r' AND role='assistant'")[0][0]


@pytest.fixture
def session(monkeypatch):
    core = coordinator.runtime
    monkeypatch.setattr(core, "owner", LEASE | {"expiresAt": time.monotonic() + 120})
    monkeypatch.setattr(core, "mode", "meeting")
    monkeypatch.setattr(core, "started", True)
    monkeypatch.setattr(core, "presentation", None)
    monkeypatch.setattr(core, "interrupt_hold", False)
    return core


def replay(event, rid="r"):
    return TestClient(app).post("/api/meeting/replay", json=LEASE | {"runId": rid, "eventId": event})


@pytest.mark.parametrize("source", ["qq", "feishu", "third-party", "wechat", "virtual", "unknown"])
def test_remote_author_cannot_use_meeting_replay_even_when_its_history_is_visible(source, session):
    event = visible(source)
    history = TestClient(app).get("/api/life/history").json()["messages"]
    assert any(m["text"] == "full" and m["source"] == source for m in history)
    assert not checkpoint.replay_text("r", event)
    assert replay(event).status_code == 409
    assert not session.presentation and not session.interrupt_hold


@pytest.mark.parametrize("fault", [
    "run", "message", "sibling", "audience", "inbox", "receipt", "tag", "hidden", "missing",
])
def test_inconsistent_legacy_evidence_never_confers_replay_authority(session, fault):
    delivery_ledger.ensure_schema()
    event = visible()
    if fault == "inbox":
        with db.tx() as conn:
            conn.execute("""INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at)
                            VALUES('old','qq','external','a','hello','completed','r','now')""")
    else:
        with db.tx() as conn:
            conn.execute({
                "run": "UPDATE runs SET source='qq'",
                "message": "UPDATE messages SET source='qq' WHERE role='assistant'",
                "sibling": "UPDATE messages SET source='feishu' WHERE role='user'",
                "audience": "UPDATE run_audiences SET audience='im:test'",
                "receipt": "UPDATE runs SET external_message_id='external'",
                "tag": "UPDATE messages SET external_message_id='external' WHERE role='user'",
                "hidden": "UPDATE messages SET visible=0 WHERE role='assistant'",
                "missing": "DELETE FROM runs",
            }[fault])
    assert replay(event).status_code == 409
    assert not session.presentation


def test_local_signed_in_lease_can_replay_only_the_displayed_prefix(session):
    event = visible()
    assert not checkpoint.replay_text("not-the-run", event)
    assert not checkpoint.replay_text("r", db.query("SELECT event_id FROM messages WHERE role='user'")[0][0])
    result = replay(event)
    assert result.status_code == 200 and result.json()["presentation"]["text"] == "full"


def test_legacy_local_history_keeps_its_replay_after_schema_upgrade(session):
    db.reset()
    legacy(state.DATA_DIR / "momo.db")
    local = checkpoint.live_messages()[-1]
    assert replay(local["eventId"], local["runId"]).json()["presentation"]["text"] == "reply"
    assert checkpoint.get_checkpoint("old")["messages"][0]["text"] == "old only"


@pytest.mark.parametrize("field,value", [
    ("run_id", "unknown"), ("event_id", "external-event"), ("source", "qq"),
    ("source", "other-provider"), ("external_message_id", "external-id"),
])
def test_migrated_archive_replay_requires_intact_local_provenance(field, value):
    import sqlite3
    db.reset()
    path = state.DATA_DIR / "momo.db"
    legacy(path)
    with sqlite3.connect(path) as archive:
        archive.execute("INSERT INTO messages VALUES('old',1,'assistant','Old reply.','t')")
    old = checkpoint.get_checkpoint("old")["messages"][-1]
    assert checkpoint.replay_text(old["runId"], old["eventId"]) == "Old reply."
    with db.tx() as conn:
        conn.execute(f"UPDATE messages SET {field}=? WHERE session_id='old' AND seq=1", (value,))
    event = db.query("SELECT run_id,event_id FROM messages WHERE session_id='old' AND seq=1")[0]
    assert not checkpoint.replay_text(event["run_id"], event["event_id"])
