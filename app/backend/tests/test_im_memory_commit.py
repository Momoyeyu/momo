"""A delivery callback may run after restart, outside the generating turn's context."""

import pytest

from app.core import db
from app.services import checkpoint, delivery_ledger, memory


CONTACT = "social:fixture:one"
OTHER = "social:fixture:two"


def _begin(run, audience, source):
    gen = checkpoint.generation()
    with checkpoint.audience_scope(audience):
        assert checkpoint.begin_turn("question", gen, run, run_id=run, source=source)
        assert checkpoint.append_sentence("answer", gen, run, run_id=run)
    return gen


def _stage(run, audience, operation):
    # The incoming QQ text is already visible. Bind the mutation to the generated,
    # still unseen answer so it goes through the pending/receipt path.
    event = db.query("SELECT event_id FROM messages WHERE run_id=? AND role='assistant'", (run,))[0][0]
    with memory.audience_scope(audience):
        note = memory.add_memory("before")
        with memory.source_scope([event], generation=checkpoint.generation()):
            if operation == "update":
                memory.update_memory(note["id"], "after")
            elif operation == "delete":
                memory.delete_memory(note["id"])
            else:
                memory.set_pinned(note["id"], True)
        assert memory.list_memories() == [note]
    return note["id"]


def _prepare_reply(operation="update", audience=CONTACT, *, segmented=False):
    delivery_ledger.ensure_schema()
    row = delivery_ledger.record_incoming(
        "qq", "bot", "msg", "question", status="processing", peer_id="contact", sender_id="contact",
        self_id="self", audience=audience, policy_revision="1", attachments=[], display_text=None, qq_metadata={},
    )
    run = row["run_id"]
    gen = _begin(run, audience, "qq")
    note = _stage(run, audience, operation)
    checkpoint.finish_turn(gen, run, run_id=run)
    route = {"pluginId": "momo-qq", "accountId": "bot", "selfId": "self", "peerId": "contact"}
    if segmented:
        for index, text in enumerate(("ans", "wer")):
            assert delivery_ledger.register_command(
                run, f"part-{index}", 1, "channels.send", dict(route, text=text),
                segment={"id": f"out:{run}:{index}", "index": index, "start": index * 3,
                         "end": (index + 1) * 3, "text": text, "generation": gen},
            )
    else:
        assert delivery_ledger.register_command(run, "reply", 1, "channels.send", dict(route, text="answer"))
    return run, note


def _receipt(run, command_id="reply", expected="shown"):
    assert delivery_ledger.apply_receipt({
        "commandId": command_id, "runId": run, "status": "delivered", "pluginId": "momo-qq",
        "accountId": "bot", "peerId": "contact",
    })
    assert db.query("SELECT status FROM runs WHERE id=?", (run,))[0][0] == expected
    return db.query("SELECT status FROM pending_memory_mutations WHERE run_id=?", (run,))[0][0]


@pytest.mark.parametrize("operation", ["update", "delete", "pin"])
def test_late_receipt_commits_only_the_original_audience(operation):
    for audience in ("owner", CONTACT, OTHER):
        _begin(audience, audience, "meeting" if audience == "owner" else "qq")
    run, note = _prepare_reply(operation)
    with db.tx() as c:
        c.execute("UPDATE sessions SET summary='local' WHERE id='live'")
        c.executemany("INSERT INTO audience_summaries(audience,summary) VALUES(?,?)",
                      [(CONTACT, "contact"), (OTHER, "other")])
        c.execute("CREATE TABLE pi_harness_sessions(run_id, audience, revoked DEFAULT 0, leaf_id, revision DEFAULT 0)")
        c.execute("CREATE TABLE pi_harness_entries(run_id)")
        c.executemany("INSERT INTO pi_harness_sessions(run_id,audience) VALUES(?,?)",
                      [(key, key) for key in ("owner", CONTACT, OTHER)])
        c.execute("INSERT INTO pi_harness_entries SELECT run_id FROM pi_harness_sessions")

    db.reset()
    with memory.audience_scope(OTHER):
        assert _receipt(run) == "applied"
        assert memory.list_memories() == []
    assert _receipt(run) == "applied"  # duplicate receipt has no further effect
    changed = operation != "pin"
    assert checkpoint.live_summary() == "local"
    assert dict(db.query("SELECT audience,summary FROM audience_summaries")) == {
        CONTACT: "" if changed else "contact", OTHER: "other",
    }
    assert dict(db.query("SELECT audience,revoked FROM pi_harness_sessions")) == {
        "owner": 0, CONTACT: int(changed), OTHER: 0,
    }
    assert {row[0] for row in db.query("SELECT run_id FROM pi_harness_entries")} == (
        {"owner", OTHER} if changed else {"owner", CONTACT, OTHER}
    )
    suppressed = {row[0] for row in db.query("SELECT run_id FROM messages JOIN suppressed_sources USING(event_id)")}
    assert suppressed == {"update": {CONTACT}, "delete": {CONTACT, run}, "pin": set()}[operation]
    with memory.audience_scope(CONTACT):
        notes = memory.list_memories()
        if operation == "delete":
            assert notes == []
        else:
            assert notes[0]["id"] == note
            assert notes[0]["content"] == ("after" if operation == "update" else "before")
            assert notes[0]["pinned"] == (operation == "pin")


@pytest.mark.parametrize("audience", [CONTACT, "owner"])
def test_old_run_uses_matching_inbox_when_run_audience_missing(audience):
    run, _ = _prepare_reply(audience=audience)
    with db.tx() as c:
        c.execute("DELETE FROM run_audiences WHERE run_id=?", (run,))
        c.execute("UPDATE sessions SET summary='owner only' WHERE id='live'")
    assert _receipt(run) == "applied"
    assert db.query("SELECT audience FROM run_audiences WHERE run_id=?", (run,))[0][0] == audience
    assert checkpoint.live_summary() == ("" if audience == "owner" else "owner only")
    with memory.audience_scope(audience):
        assert memory.list_memories()[0]["content"] == "after"


@pytest.mark.parametrize("operation", ["update", "delete", "pin"])
@pytest.mark.parametrize("corruption", [
    "UPDATE memory_audiences SET audience='owner'",
    "DELETE FROM memory_audiences",
    "UPDATE run_audiences SET audience='owner'",
    "UPDATE inbox SET source='unrelated'",
    "UPDATE inbox SET audience=''",
    "UPDATE pending_memory_mutations SET generation=generation-1",
])
def test_invalid_binding_cancels_mutation_without_losing_receipt(corruption, operation):
    run, note = _prepare_reply(operation)
    with db.tx() as c:
        c.execute(corruption)
    assert _receipt(run) == "cancelled"
    assert tuple(db.query("SELECT content,pinned FROM memories WHERE id=?", (note,))[0]) == ("before", 0)
    assert not db.query("SELECT * FROM suppressed_sources")


def test_unbound_external_run_cannot_fall_back_to_owner():
    run, _ = _prepare_reply(audience="owner")
    with db.tx() as c:
        c.execute("DELETE FROM inbox")
        c.execute("DELETE FROM run_audiences")
    assert _receipt(run) == "cancelled"
    assert memory.list_memories()[0]["content"] == "before"


def test_legacy_local_ack_without_inbox_or_audience_metadata():
    gen = _begin("local", "owner", "meeting")
    _stage("local", "owner", "update")
    with db.tx() as c:
        c.execute("DELETE FROM memory_audiences")
        c.execute("DROP TABLE run_audiences")
    with memory.audience_scope(OTHER):
        assert checkpoint.acknowledge("local", "answer", gen)
    assert memory.list_memories()[0]["content"] == "after"


def test_segmented_reply_waits_for_final_receipt_and_does_not_suppress_foreign_sources():
    _begin("local", "owner", "meeting")
    _begin("earlier", CONTACT, "qq")
    run, note = _prepare_reply(segmented=True)
    with db.tx() as c:
        # A bad provenance link in a restored save cannot grant access to a foreign run.
        c.execute("""INSERT INTO memory_sources SELECT ?,event_id FROM messages
                     WHERE run_id IN ('earlier','local') AND role='user'""", (note,))
    assert _receipt(run, "part-0", "generated") == "pending"
    assert db.query("SELECT content FROM memories WHERE id=?", (note,))[0][0] == "before"
    assert not db.query("SELECT * FROM suppressed_sources")
    db.reset()
    assert _receipt(run, "part-1") == "applied"
    assert [row[0] for row in db.query("SELECT run_id FROM messages JOIN suppressed_sources USING(event_id)")] == [
        "earlier"
    ]
    assert {row[0] for row in db.query("SELECT run_id FROM messages JOIN memory_sources USING(event_id)")} == {run}


def test_another_provider_can_commit_by_recorded_run_without_inbox():
    # Direct checkpoint ACK isolates storage from any platform-specific transport.
    gen = _begin("external", CONTACT, "fixture-im")
    _stage("external", CONTACT, "delete")
    with db.tx() as c:
        c.execute("UPDATE sessions SET summary='untouched' WHERE id='live'")
    assert checkpoint.acknowledge("external", "answer", gen)
    assert checkpoint.live_summary() == "untouched"
    with memory.audience_scope(CONTACT):
        assert memory.list_memories() == []
