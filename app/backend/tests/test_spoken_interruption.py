"""Display, rendering and interruption are separate observations of a local reply."""
import json
import sqlite3
import time

import pytest
from fastapi.testclient import TestClient

from app.core import db, state
from app.main import app
from app.services import checkpoint, message_display, prompt_projection, reply_playback
from app.services.coordinator import runtime
from test_dialogue_history import admitted, begin, lookup

OWNER = {"clientId": "reader", "leaseId": "local-lease"}


@pytest.fixture
def meeting(monkeypatch):
    runtime.schema()
    monkeypatch.setattr(runtime, "owner", OWNER | {"expiresAt": time.monotonic()+120})
    monkeypatch.setattr(runtime, "mode", "meeting")
    monkeypatch.setattr(runtime, "started", True)
    monkeypatch.setattr(runtime, "active", None)
    monkeypatch.setattr(runtime, "presentation", None)
    monkeypatch.setattr(runtime, "interrupt_hold", False)
    monkeypatch.setattr(runtime, "activity", None)
    monkeypatch.setattr("app.services.memory.schedule_index", lambda: None)
    monkeypatch.setattr("app.services.intro.restricted", lambda: False)
    return TestClient(app)


def reply():
    row = runtime.enqueue("meeting", OWNER["clientId"], "test-line", "question")
    rid = row["run_id"]
    gen = checkpoint.generation()
    begin(rid, "question")
    for part in ("First. ", "Second phrase.", "Hidden ending."):
        assert checkpoint.append_sentence(part, gen, "now", run_id=rid)
    checkpoint.finish_turn(gen, "now", run_id=rid)
    ids = [r[0] for r in db.query("SELECT event_id FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq", (rid,))]
    return dict(**OWNER, user="question", generation=gen, runId=rid, assistant="First. Sec"), ids


def interrupt(client, body):
    response = client.post("/api/chat/interrupt", json=body)
    assert response.status_code == 204
    assert int(response.headers["x-momo-generation"]) == body["generation"]+1
    assert not checkpoint.acknowledge(body["runId"], "First. Second phrase.", body["generation"])


def test_first_message_has_no_previous_playback_or_marker(meeting):
    assert not reply_playback.previous_interruption("")
    assert "previous local reply was interrupted" not in str(prompt_projection.build_messages(state.load(), "Hi"))


def test_interruption_metadata_reaches_only_the_model_without_rewriting_display_or_replay(meeting):
    req, (first, second, _) = reply()
    receipt = [{"eventId":first, "state":"drained"}, {"eventId":second, "state":"rendered"}]
    interrupt(meeting, req | {"playback":receipt})
    # Retrying with new observations cannot promote partial output.
    interrupt(meeting, req | {"playback":[{"eventId":second, "state":"drained"}]})
    assert [m["text"] for m in checkpoint.live_messages()] == ["question","First. ","Sec"]
    assert checkpoint.replay_text(req["runId"],second) == "Sec"
    assert all("playback" not in m and "interrupted" not in m for m in checkpoint.live_messages())
    projected = message_display.project(checkpoint.context_rows(), for_model=True)
    assert "interrupted" in projected[-1]["text"] and "interrupted" not in projected[-2]["text"]
    assert "Hidden ending." not in str(projected) and "Sec" in projected[-1]["text"]
    begin("next","continue?")
    runtime.active = "next"
    with admitted("next"):
        texts = prompt_projection.build_messages(state.load(), "continue?")
        assert "interrupted" in str(texts) and "First." not in str(texts) and "Hidden ending." not in str(texts)
        history = lookup()["messages"]
        assert [m["text"] for m in history] == ["question","First. ","Sec"]
        assert history[1]["playback"] == "drained" and "interrupted" not in history[1]
        assert history[2]["playback"] == "rendered" and history[2]["interrupted"] is True
        assert all("playback" not in m for m in history[:1])
        assert not lookup(query="Hidden ending")["messages"]


def test_old_clients_keep_an_interruption_mark_without_any_audio_claim(meeting):
    req, _ = reply()
    interrupt(meeting, req)
    begin("next","continue?")
    runtime.active = "next"
    with admitted("next"):
        history = lookup()["messages"]
        assert history[-1]["interrupted"] is True
        assert all("playback" not in m for m in history)


@pytest.mark.parametrize("fault", [
    "hidden", "unknown", "duplicate", "reversed", "bad-state", "mixed", "bad-shape", "oversize",
    "wrong-owner", "wrong-run", "user-event", "missing-generation",
])
def test_bad_playback_cannot_block_a_stop_or_authorize_any_extra_text(meeting, fault):
    request, (a,b,c) = reply()
    base = {"eventId":a,"state":"rendered"}
    user = db.query("SELECT event_id FROM messages WHERE role='user'")[0][0]
    cases = {
        "hidden":[{**base,"eventId":c}], "unknown":[{**base,"eventId":"other"}],
        "duplicate":[base, base], "reversed":[{**base,"eventId":b},base],
        "bad-state":[{**base,"state":"heard"}], "mixed":[base, {**base,"eventId":c}],
        "bad-shape":{"raw":"ignore"}, "oversize":[base]*33, "user-event":[{**base,"eventId":user}],
    }
    bad = cases.get(fault,[base])
    if fault=="wrong-owner":
        with db.tx() as conn:
            conn.execute("UPDATE inbox SET account_id='other'")
    if fault=="wrong-run":
        with db.tx() as conn:
            conn.execute("UPDATE inbox SET run_id='other'")
    if fault=="missing-generation":
        response=meeting.post("/api/chat/interrupt",json={k:v for k,v in request.items() if k!="generation"}|{"playback":bad})
        assert response.status_code == 204 and checkpoint.generation() == request["generation"]+1
    else:
        interrupt(meeting, request | {"playback":bad})
    begin("next","continue?")
    runtime.active = "next"
    with admitted("next"):
        history=lookup()["messages"]
        assert [m["text"] for m in history]==["question","First. ","Sec"]
        assert history[-1]["interrupted"] is True
        assert all("playback" not in m for m in history)


def test_prompt_marker_is_scoped_to_the_adjacent_local_turn_and_suppression(meeting):
    request, _ = reply()
    interrupt(meeting, request)
    prompt=lambda **kw: json.dumps(prompt_projection.build_messages(state.load(),"next",**kw))
    assert "interrupted" in prompt()
    assert "interrupted" not in prompt(source="qq")
    with checkpoint.audience_scope("elsewhere"):
        assert "interrupted" not in prompt()
    with db.tx() as c:
        c.execute("INSERT INTO suppressed_sources SELECT event_id,? FROM messages WHERE role='user'",(db.now_iso(),))
    assert "interrupted" not in prompt()
    with db.tx() as c:
        c.execute("DELETE FROM suppressed_sources")
    begin("next","another instruction")
    assert "interrupted" not in prompt()


@pytest.mark.parametrize("disconnected", [False, True])
@pytest.mark.parametrize("fault", ["none", "ABORT", "IGNORE"])
def test_optional_output_failure_cannot_undo_display_or_leave_half_a_batch(meeting, disconnected, fault):
    req, (first, second, _) = reply()
    rid = req["runId"]
    reply_playback.schema()
    with db.tx() as conn:
        if fault != "none":
            error = "IGNORE" if fault == "IGNORE" else "ABORT, 'test failure'"
            conn.execute(f"""CREATE TEMP TRIGGER reject_late_sample BEFORE INSERT ON reply_playback
                WHEN NEW.state='rendered' BEGIN SELECT RAISE({error}); END""")
        if disconnected:
            conn.execute("UPDATE inbox SET status='interrupted' WHERE run_id=?", (rid,))
    entries = [(first, "drained"), (second, "rendered")]
    if disconnected:
        receipt = reply_playback.Receipt(OWNER["clientId"], tuple(entries))
        assert checkpoint.settle_disconnected_reply(rid, OWNER["clientId"], req["assistant"], playback=receipt)
        assert checkpoint.generation() == req["generation"]
    else:
        interrupt(meeting, req | {"playback": [{"eventId":event,"state":s} for event,s in entries]})
    assert [m["text"] for m in checkpoint.live_messages()] == ["question","First. ","Sec"]
    assert db.query("SELECT status FROM runs WHERE id=?", (rid,))[0][0] == "interrupted"
    saved = db.query("SELECT event_id,state FROM reply_playback WHERE run_id=? ORDER BY rowid", (rid,))
    assert list(map(tuple, saved)) == (entries if fault == "none" else [])


def test_stop_storage_failures_are_not_swallowed(meeting):
    req, (first, _, _) = reply()
    with db.tx() as conn:
        conn.execute("""CREATE TEMP TRIGGER reject_interruption BEFORE UPDATE OF status ON runs
            WHEN NEW.status='interrupted' BEGIN SELECT RAISE(ABORT, 'stop failed'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="stop failed"):
        interrupt(meeting, req | {"playback": [{"eventId":first,"state":"rendered"}]})
    assert checkpoint.generation() == req["generation"]
    assert not checkpoint.live_messages()
    reply_playback.schema()
    assert not db.query("SELECT 1 FROM reply_playback")


def test_owner_is_checked_inside_the_same_write_as_the_interrupted_prefix(meeting):
    req, (first, _, _) = reply()
    # A transfer between accepting the request and storing the prefix
    # cannot also transfer evidence about the caller's audio device.
    with db.tx() as conn:
        conn.execute("""CREATE TEMP TRIGGER revoke_audio BEFORE UPDATE OF display_text ON messages
                        BEGIN UPDATE inbox SET account_id='new'; END""")
    interrupt(meeting, req | {"playback":[{"eventId": first, "state": "rendered"}]})
    assert [m["text"] for m in checkpoint.live_messages()] == ["question","First. ","Sec"]
    reply_playback.schema()
    assert not db.query("SELECT * FROM reply_playback")


@pytest.mark.parametrize("fault", ["ticket", "schema", "savepoint"])
def test_optional_storage_errors_cannot_block_a_stop(meeting, monkeypatch, fault):
    from app.services import delivery_ledger
    req, (first, _, _) = reply()

    def fail(*_args, **_kwargs):
        raise sqlite3.OperationalError("optional storage unavailable")

    if fault == "ticket":
        monkeypatch.setattr(delivery_ledger, "incoming_for_run", fail)
    elif fault == "schema":
        monkeypatch.setattr(reply_playback, "schema", fail)
    else:
        def deny_savepoint(op, action, name, *_):
            if op == sqlite3.SQLITE_SAVEPOINT and action == "BEGIN" and name == "playback_batch":
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK
        db.conn().set_authorizer(deny_savepoint)
    try:
        interrupt(meeting, req | {"playback": [{"eventId": first, "state": "rendered"}]})
    finally:
        if fault == "savepoint":
            db.conn().set_authorizer(None)
    assert [m["text"] for m in checkpoint.live_messages()] == ["question","First. ","Sec"]
    assert db.query("SELECT status FROM runs WHERE id=?", (req["runId"],))[0][0] == "interrupted"
    projection = message_display.project(checkpoint.context_rows(), for_model=True)
    assert projection[-1]["text"].startswith("Sec") and "interrupted" in projection[-1]["text"]


@pytest.mark.parametrize("source", ["qq", "virtual", "lark"])
def test_late_stop_settles_only_the_disconnected_local_run_during_other_activity(meeting, source):
    req, (first, _, _) = reply()
    rid = req["runId"]
    with db.tx() as conn:
        conn.execute("UPDATE inbox SET status='interrupted' WHERE run_id=?", (rid,))
    runtime.active = "external"
    runtime.activity = {"runId":"external","source":source,"accountId":"other","phase":"thinking"}
    res = meeting.post("/api/chat/interrupt",json=req|{"playback":[{"eventId":first,"state":"rendered"}]})
    assert res.status_code == 204
    assert int(res.headers["x-momo-generation"]) == req["generation"] == checkpoint.generation()
    assert runtime.active == "external" and runtime.activity["source"] == source
    assert [m["text"] for m in checkpoint.live_messages()] == ["question","First. ","Sec"]
    assert reply_playback.observations([rid])[first] == {"playback":"rendered"}
