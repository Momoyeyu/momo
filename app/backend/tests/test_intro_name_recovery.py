"""An explicitly accepted nickname survives an unspoken first greeting."""

import json

import pytest

from app.core import db
from app.models import first_meeting
from app.services import archive, checkpoint, dictation, intro, llm, memory, onboarding, turn
from test_intro import ready


@pytest.fixture
def naming(monkeypatch):
    ready(monkeypatch)
    intro.did_boot()
    opening = onboarding.opening(None)
    checkpoint.acknowledge(
        opening[0]["runId"], "".join(e["text"] for e in opening), opening[0]["generation"]
    )
    choice = {"action": "name", "name": "Rain", "quote": "Call me Rain"}
    answer = {"function": {"name": "first_meeting_result", "arguments": json.dumps(choice)}}
    monkeypatch.setattr(llm, "chat_completion", lambda *_a, **_kw: {"tool_calls": [answer]})


def save_name():
    gen, at = checkpoint.generation(), db.now_iso()
    assert checkpoint.begin_turn("Call me Rain", gen, at, run_id="naming")
    onboarding.resolve("Call me Rain", gen, at)
    return intro.status()["memoryId"]


def assert_reachable():
    result = intro.status()
    assert result["phase"] == "memory"
    note, = memory.list_memories()
    assert note["id"] == result["memoryId"] and "Rain" in note["content"]
    assert not note["pinned"]
    assert [m["text"] for m in checkpoint.live_messages() if m["role"] == "user"] == ["Call me Rain"]
    assert not onboarding.expects_name(allow_new=True)
    assert not onboarding.opening(None)
    memory.set_pinned(note["id"], True)
    assert intro.confirm_memory()["phase"] == "return_title"


@pytest.mark.parametrize("failure", ["timeout", "empty"])
def test_unanswered_greeting_leaves_one_pinnable_note(naming, monkeypatch, failure):
    def provider(*_args, **_kwargs):
        if failure == "timeout":
            raise llm.LlmError("llm timeout")
        return iter(())

    monkeypatch.setattr(llm, "chat_stream", provider)
    events = list(turn.run_turn("Call me Rain", first_meeting=True, run_id="naming"))
    assert any(e["t"] == "error" for e in events)
    assert not db.query("SELECT * FROM messages WHERE run_id='naming' AND role='assistant' AND visible=1")
    assert db.query("SELECT status FROM runs WHERE id='naming'")[0]["status"] == "failed"
    # It must already be visible before a reload or an intro status poll.
    assert len(memory.list_memories()) == 1
    assert_reachable()


@pytest.mark.parametrize("interrupt", [False, True])
def test_empty_display_receipt_keeps_only_the_players_input(naming, interrupt):
    save_name()
    at = db.query("SELECT at FROM runs WHERE id='naming'")[0]["at"]
    gen = checkpoint.generation()
    assert checkpoint.append_sentence("Unseen", gen, at)
    if interrupt:
        onboarding.interrupt("Call me Rain", "", gen, run_id="naming")
    else:
        assert checkpoint.acknowledge("naming", "", gen)
    assert len(memory.list_memories()) == 1
    assert "Unseen" not in str(checkpoint.live_messages())
    assert_reachable()


@pytest.mark.parametrize("backup", [False, True])
def test_upgrade_recovers_only_the_saved_name_source(naming, backup):
    save_name()
    # Recreate the old package's persisted failed state.
    with db.tx() as c:
        c.execute("UPDATE messages SET visible=0,status='failed' WHERE run_id='naming'")
        c.execute("UPDATE runs SET status='failed' WHERE id='naming'")
    assert not memory.list_memories()
    if backup:
        archive.import_data(archive.export_data())
    else:
        db.reset()
    intro.initialize()
    intro.initialize()
    assert_reachable()
    assert len(db.query("SELECT * FROM memories")) == 1


@pytest.mark.parametrize("existing", [
    "第一次见面，你让我叫你「小雨」。",
    "When we met, you asked me to call you 小雨.",
    "初めて会った日、「小雨」って呼ぶことにした。",
])
def test_recovered_note_keeps_its_original_spelling_for_voice_input(naming, existing):
    # These are persisted release strings, deliberately independent of FIRST_NOTE.
    target = save_name()
    with db.tx() as c:
        c.execute("UPDATE memories SET content=? WHERE id=?", (existing, target))
        c.execute("""UPDATE messages SET text='叫我小雨',display_text='叫我小雨',
                     visible=0,status='failed' WHERE run_id='naming'""")
    assert not dictation._saved_name()
    intro.initialize()
    assert dictation._saved_name() == "小雨"
    assert [row["content"] for row in memory.list_memories()] == [existing]
    memory.delete_memory(target)
    assert not dictation._saved_name()
    assert intro.status()["phase"] == "naming"


def test_deleted_note_can_be_reentered_without_recreating_it(naming):
    target = save_name()
    memory.delete_memory(target)
    assert intro.status()["phase"] == "naming"
    assert intro.can_boot()
    assert onboarding.expects_name()
    assert not onboarding.opening(None)
    assert memory.list_memories() == []
    assert not db.query("SELECT 1 FROM memories WHERE id=?", (target,))
    gen, at = checkpoint.generation(), db.now_iso()
    assert checkpoint.begin_turn("Call me Rain", gen, at, run_id="retry")
    onboarding.resolve("Call me Rain", gen, at)
    updated = intro.status()
    assert updated["phase"] == "memory" and not updated.get("nameMissing")
    note, = memory.list_memories()
    assert note["id"] == updated["memoryId"] and note["id"] != target
    assert not db.query("SELECT 1 FROM memories WHERE id=?", (target,))


@pytest.mark.parametrize("change", [
    "UPDATE run_audiences SET audience='other' WHERE run_id='naming'",
    "DELETE FROM run_audiences WHERE run_id='naming'",
    "UPDATE messages SET display_text=NULL WHERE run_id='naming'",
    "DELETE FROM intro_runs WHERE run_id='naming'",
    "INSERT OR REPLACE INTO memory_audiences SELECT id, 'other' FROM memories",
])
def test_incomplete_or_unrelated_sources_require_a_new_name(naming, change):
    save_name()
    with db.tx() as c:
        c.execute("UPDATE messages SET visible=0,status='failed' WHERE run_id='naming'")
        c.execute(change)
    progress = intro.status()
    assert progress["phase"] == "naming" and progress["nameMissing"]
    assert not db.query("SELECT 1 FROM messages WHERE run_id='naming' AND visible=1")
    assert not memory.list_memories()


def test_no_change_to_an_unrelated_unanswered_message(naming):
    save_name()
    gen, at = checkpoint.generation(), db.now_iso()
    assert checkpoint.begin_turn("Different text", gen, at)
    checkpoint.discard_unanswered_turn(gen, at)
    assert "Different text" not in str(checkpoint.live_messages())
    assert_reachable()


def test_never_restore_suppressed_name_or_reopen_a_completed_setup(naming):
    target = save_name()
    with db.tx() as c:
        c.execute("INSERT INTO suppressed_sources SELECT event_id,? FROM messages WHERE run_id='naming'", (db.now_iso(),))
        c.execute("UPDATE messages SET visible=0,status='failed' WHERE run_id='naming'")
    assert intro.status()["phase"] == "naming"
    assert memory.list_memories() == []
    with db.tx() as c:
        first_meeting.save_intro(c, {"phase": "completed", "memoryId": target})
    intro.initialize()
    assert intro.status()["phase"] == "completed"
    assert not memory.list_memories()
