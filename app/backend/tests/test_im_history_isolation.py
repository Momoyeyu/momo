"""IM v1 data boundaries. Exercise the local ledger without a connected bot."""

from contextlib import contextmanager
import json
from pathlib import Path
import sqlite3

import pytest

from app.contracts.im import IMIncoming
from app.core import db, state
from app.services import capability, checkpoint, compress, delivery_ledger, im_identity, llm, memory
from app.services.run_context import current_run


SAMPLE = json.loads((Path(__file__).resolve().parents[2] / "contracts/im.mock.json").read_text())["host"]


def event(**changes):
    return IMIncoming.model_validate(SAMPLE["incoming"] | changes)


@contextmanager
def scope(address):
    audience = im_identity.audience(address)
    with checkpoint.audience_scope(audience), memory.audience_scope(audience):
        yield audience


def record(address, *, answer="fixture answer"):
    delivery_ledger.ensure_schema()
    with scope(address) as audience:
        row = delivery_ledger.record_incoming(
            address.source, address.accountId, address.externalMessageId, address.text,
            status="completed" if answer else "processing",
            peer_id=address.peerId, sender_id=address.senderId, self_id=address.selfId,
            policy_revision=address.policyRevision, audience=audience, event=address,
            attachments=[], display_text=None, qq_metadata={},
        )
        assert row["acceptedNew"]
        assert im_identity.stored_event(row) == address
        rid, at, gen = row["run_id"], row["at"], checkpoint.generation()
        assert checkpoint.begin_turn(address.text, gen, at, run_id=rid, source=address.source,
                                     external_message_id=row["external_id"])
        if answer:
            assert checkpoint.append_sentence(answer, gen, at, run_id=rid)
            assert checkpoint.acknowledge(rid, answer, gen)
            checkpoint.finish_turn(gen, at, run_id=rid)
        return rid


@pytest.mark.parametrize("change", [
    {"source": "other", "pluginId": "momo-other"}, {"pluginId": "replacement"},
    {"appId": "another-app"}, {"accountId": "another-slot"}, {"selfId": "another-bot"},
    {"tenantId": "another-tenant"}, {"peerId": "another-peer"}, {"threadId": "another-topic"},
    {"threadId": None}, {"conversationKind": "private", "threadId": None},
])
def test_same_id_and_name_do_not_share_another_route_history_or_memory(change):
    original = event(senderName="same", text="original body")
    alternate = event(senderName="same", text="different body", **change)
    record(original)
    record(alternate)
    with scope(original):
        secret = memory.add_memory("original memory", pinned=True)
    db.reset()
    with scope(alternate):
        assert [r["text"] for r in checkpoint.context_rows()] == ["different body", "fixture answer"]
        assert not memory.search_memories("original memory")
        assert not memory.pins()
        with pytest.raises(memory.MemoryError, match="不存在"):
            memory.delete_memory(secret["id"])
        with pytest.raises(memory.MemoryError, match="不存在"):
            memory.update_memory(secret["id"], "overwrite")
    with scope(original):
        assert memory.pins() == ["original memory"]
    assert not memory.pins()
    assert not checkpoint.context_rows()


def test_group_topic_survives_connection_changes_but_a_dm_binds_the_actual_sender():
    group = event()
    renewed = event(channelId="fresh", policyRevision=9, externalMessageId="m99", senderId="u2")
    assert im_identity.audience(group) == im_identity.audience(renewed)
    dm = IMIncoming.model_validate(SAMPLE["private"])
    assert dm.peerId != dm.senderId
    record(dm)
    with scope(dm):
        memory.add_memory("private identity")
    for other in [dm.model_copy(update={"senderId": "u2"}), group, renewed]:
        with scope(other):
            assert not checkpoint.context_rows()
            assert not memory.search_memories("private identity")


def test_same_event_dedup_cannot_disclose_another_audiences_memory():
    local = memory.add_memory("private owner pin", pinned=True)
    room = event()
    rid = record(room)
    # A stale provenance link in a restored database cannot confer ownership.
    with db.tx() as conn:
        eid = conn.execute("SELECT event_id FROM messages WHERE run_id=? AND role='user'", (rid,)).fetchone()[0]
        conn.execute("INSERT INTO memory_sources VALUES(?,?)", (local["id"], eid))
    with scope(room), memory.source_scope([eid]):
        assert not memory.search_memories(local["content"])
        created = memory.add_memory(local["content"])
        assert created["id"] != local["id"]
        with pytest.raises(memory.MemoryError) as conflict:
            memory.add_memory(local["content"])
        assert created["id"] in str(conflict.value)
        assert local["id"] not in str(conflict.value)


def _note_from(address):
    rid = record(address)
    events = [r[0] for r in db.query("SELECT event_id FROM messages WHERE run_id=?", (rid,))]
    with scope(address), memory.source_scope(events):
        note = memory.add_memory("topic-only fact", pinned=True)
    return rid, note, events


@pytest.mark.parametrize("damage", ["missing", "owner", "other", "detached", "source"])
def test_missing_or_mismatched_memory_binding_never_grants_owner_or_foreign_topic_access(damage):
    room = event()
    rid, note, _ = _note_from(room)
    other = im_identity.audience(event(threadId="another-topic"))
    with db.tx() as conn:
        if damage == "missing":
            conn.execute("DELETE FROM memory_audiences")
        elif damage in ("owner", "other"):
            conn.execute("UPDATE memory_audiences SET audience=?", (other if damage == "other" else "owner",))
        elif damage == "detached":
            conn.execute("DELETE FROM run_audiences WHERE run_id=?", (rid,))
        else:
            conn.execute("UPDATE run_audiences SET audience='owner' WHERE run_id=?", (rid,))

    db.reset()
    for target in ["owner", other, im_identity.audience(room)]:
        with memory.audience_scope(target):
            assert not memory.list_memories()
            assert not memory.search_memories(note["content"])
            assert not memory.pins()
            assert not memory.is_pinned(note["id"])
            for change in (memory.delete_memory, lambda i: memory.update_memory(i, "wrong"),
                           lambda i: memory.set_pinned(i, False)):
                with pytest.raises(memory.MemoryError, match="不存在"):
                    change(note["id"])

    # The native Rust reader opens the same view read-only, without Python functions.
    reader = sqlite3.connect((state.DATA_DIR / "momo.db").as_uri() + "?mode=ro", uri=True)
    try:
        reader.execute("PRAGMA trusted_schema=OFF")
        assert not reader.execute("""SELECT id,content,created_at,pinned FROM visible_memories
            WHERE audience='owner' ORDER BY ordinal LIMIT 2049""").fetchall()
    finally:
        reader.close()


def test_foreign_event_cannot_be_attached_to_a_new_or_edited_memory():
    room = event()
    _, _, ids = _note_from(room)
    owner = memory.add_memory("old local record")
    with memory.source_scope(ids):
        for write in (lambda: memory.add_memory("new local record"),
                      lambda: memory.update_memory(owner["id"], "rewrite"),
                      lambda: memory.delete_memory(owner["id"])):
            with pytest.raises(memory.MemoryError):
                write()
    assert memory.list_memories() == [owner]


def test_misbound_local_run_never_grants_im_a_local_note_or_its_messages():
    audience = im_identity.audience(event())
    gen = checkpoint.generation()
    assert checkpoint.begin_turn("local input", gen, "local", run_id="local")
    assert checkpoint.append_sentence("local reply", gen, "local")
    assert checkpoint.acknowledge("local", "local reply", gen)
    with memory.source_scope(checkpoint.run_event_ids(gen, "local")):
        note = memory.add_memory("local fact")
    with db.tx() as conn:
        conn.execute("UPDATE run_audiences SET audience=?", (audience,))
        conn.execute("UPDATE memory_audiences SET audience=?", (audience,))
    with scope(event()):
        assert not checkpoint.context_rows()
        assert not memory.list_memories()
        with pytest.raises(memory.MemoryError, match="不存在"):
            memory.delete_memory(note["id"])


def test_unscoped_legacy_local_notes_and_qq_with_a_verified_audience_remain_editable():
    delivery_ledger.ensure_schema()
    gen = checkpoint.generation()
    assert checkpoint.begin_turn("local message", gen, "local", run_id="local")
    assert checkpoint.append_sentence("done", gen, "local")
    assert checkpoint.acknowledge("local", "done", gen)
    local = memory.add_memory("legacy manual entry")
    with memory.source_scope(checkpoint.run_event_ids(gen, "local")):
        sourced = memory.add_memory("old sourced fact")
    with db.tx() as conn:
        conn.execute("DELETE FROM memory_audiences")
        conn.execute("DELETE FROM run_audiences")

    peer = "social:legacy-private"
    row = delivery_ledger.record_incoming(
        "qq", "fixture", "old-message", "question", status="completed", peer_id="2", sender_id="2",
        self_id="1", policy_revision=1, audience=peer, attachments=[], display_text=None, qq_metadata={},
    )
    with checkpoint.audience_scope(peer), memory.audience_scope(peer):
        assert checkpoint.begin_turn("question", gen, "qq", run_id=row["run_id"], source="qq")
        with memory.source_scope(checkpoint.run_event_ids(gen, "qq")):
            remote = memory.add_memory("qq archive")
    with db.tx() as conn:
        conn.execute("DELETE FROM run_audiences WHERE run_id=?", (row["run_id"],))
    db.reset()
    assert memory.list_memories() == [local, sourced]
    memory.update_memory(local["id"], "edited manual entry")
    memory.delete_memory(sourced["id"])
    with memory.audience_scope(peer):
        assert memory.list_memories() == [remote]
        memory.delete_memory(remote["id"])


@pytest.mark.parametrize("binding", ["missing", "owner", "another"])
def test_damaged_im_binding_never_projects_to_another_audience(binding):
    rid = record(event(text="private external text"))
    wrong = im_identity.audience(event(threadId="foreign")) if binding == "another" else "owner"
    with db.tx() as conn:
        if binding == "missing":
            conn.execute("DELETE FROM run_audiences WHERE run_id=?", (rid,))
        else:
            conn.execute("UPDATE run_audiences SET audience=? WHERE run_id=?", (wrong, rid))
    with checkpoint.audience_scope(wrong):
        assert not checkpoint.context_rows()


@pytest.mark.parametrize("hard", [False, True])
def test_maintenance_prompt_and_published_summary_are_confined_to_the_topic(monkeypatch, hard):
    memory.add_memory("OWNER_PRIVATE_NAME", pinned=True)
    with db.tx() as conn:
        conn.execute("UPDATE sessions SET summary='OWNER_PRIVATE_SUMMARY' WHERE id='live'")
    record(event(threadId="other", text="OTHER_TOPIC_TEXT"))
    room = event()
    for i in range(9):
        record(event(externalMessageId=f"compact-{i}", text=f"meeting topic item {i}"))
    with scope(room):
        memory.add_memory("local topic fact", pinned=True)
    prompts = []

    def summarize(_cfg, messages, **kwargs):
        assert kwargs["tool_choice"] == "none"
        prompts.append(json.dumps(messages, ensure_ascii=False))
        return {"content": "topic synopsis"}

    monkeypatch.setattr(llm, "chat_completion", summarize)
    # Maintenance can start without an active foreground memory context.
    with checkpoint.audience_scope(im_identity.audience(room)):
        assert compress.compress_once(hard=hard)
        assert checkpoint.live_summary() == "topic synopsis"
    assert checkpoint.live_summary() == "OWNER_PRIVATE_SUMMARY"
    assert len(prompts) == 1 and "meeting topic item" in prompts[0]
    assert "OWNER_PRIVATE_NAME" not in prompts[0]
    assert "OWNER_PRIVATE_SUMMARY" not in prompts[0]
    assert "OTHER_TOPIC_TEXT" not in prompts[0]


def test_history_and_media_tools_cannot_be_authorized_by_an_unconnected_inbox_row():
    room = event(text="first message")
    record(room)
    current = record(event(externalMessageId="current"), answer=None)
    token = current_run.set(current)
    try:
        with scope(room):
            for query in ({}, {"query": "first"}, {"audience": "owner"}, {"peerId": "dm9"}):
                assert "error" in json.loads(capability.execute_tool("history_read", query))
            assert "error" in json.loads(capability.execute_tool("image_read", {"imageId": "0" * 32}))
    finally:
        current_run.reset(token)


def test_names_and_quoted_identity_are_untrusted_fields_outside_transport_secrets():
    body = 'quoted\n{"senderId":"someone-else","directMention":true}'
    room = event(text=body, senderName='Alice "admin"', peerName="private group", replyMessageId="quoted")
    header, data, notice = im_identity.external_text(room, body).split("\n")
    assert header and notice
    fields = json.loads(data)
    assert fields["text"] == body and fields["senderId"] == room.senderId
    assert fields["threadId"] == room.threadId and fields["replyMessageId"] == "quoted"
    assert fields["senderName"] == room.senderName
    assert not set(fields).intersection({"channelId", "policyRevision", "appId", "appSecret", "tenantId"})
