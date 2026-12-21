"""Proof of a picture is a local executor receipt, never a line of model text."""
import json

import pytest
from fastapi.testclient import TestClient

from app import main
from app.api import archive as archive_api, chat, meeting, onboarding
from app.core import db, mcp, state
from app.services import coordinator, intro, llm, memory, stage_activity as stage

ACTOR = {"avatarId": "momo-k2", "revision": "local", "expressionState": {"name": None, "intensity": 0}}
PRIVATE = "private-argument-keep-off-stage"


def tool(name, arguments):
    return {"type": "tool_calls", "calls": [{
        "type": "function", "id": PRIVATE, "function": {"name": name, "arguments": json.dumps(arguments)}
    }]}


@pytest.fixture
def client(monkeypatch):
    core = coordinator.Coordinator()
    for module in (main, archive_api, chat, meeting, onboarding, coordinator):
        monkeypatch.setattr(module, "runtime", core)
    config = state.load()
    config["settings"]["llm"] = {"url": "https://example.test", "key": "synthetic", "model": "test"}
    state.write_state(config)
    with db.tx() as conn:
        intro._save(conn, {"version": 1, "phase": "completed", "legacy": True, "languageConfirmed": True})
    with TestClient(main.app) as api:
        yield api


def enter(client):
    owner = {"clientId": "paper-owner"}
    response = client.post("/api/meeting/enter", json=owner)
    assert response.status_code == 200
    return {**owner, "leaseId": response.json()["leaseId"]}, response.json().get("roomMarks", [])


def invoke(client, owner, monkeypatch, name, args, **overrides):
    def model(_config, messages, **kwargs):
        if not any(row["role"] == "tool" for row in messages):
            yield tool(name, args)
            return
        yield {"type": "text", "delta": "那就星期六吧。"}

    monkeypatch.setattr(llm, "chat_stream", model)
    body = {**owner, "text": "帮我看看。", "stageActivity": True, "presentation": ACTOR, **overrides}
    response = client.post("/api/chat", json=body)
    assert response.status_code == 200
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events[-1]["t"] == "done", events
    assert PRIVATE not in response.text
    assert name not in response.text
    return events


def acknowledge(client, owner, events, outcome="completed"):
    end = events[-1]
    text = "".join(e["text"] for e in events if e["t"] == "sentence")
    return client.post("/api/meeting/presentation", json={
        **owner, "runId":end["runId"], "generation":end["generation"],
        "token":end["presentationToken"], "text":text, "outcome":outcome,
    })


def test_even_a_top_pinned_result_is_only_a_read(client, monkeypatch):
    owner, marks = enter(client)
    assert marks == []
    memory.add_memory(PRIVATE, pinned=True)
    frames = invoke(client, owner, monkeypatch, "memory_search", {"query":PRIVATE})
    assert frames[:2] == [stage.activity("recall", "started"), stage.activity("recall", "checked")]
    assert frames[2]["t"] == "sentence" and frames[2]["recalledPin"]
    assert stage.souvenirs() == []
    assert "stageProof" not in client.get("/api/meeting").text
    assert acknowledge(client, {**owner,"leaseId":"invalid"}, frames).status_code == 409
    assert stage.souvenirs() == []
    result = acknowledge(client, owner, frames)
    assert result.status_code == 200 and not result.json().get("newMarks")
    assert acknowledge(client, owner, frames).status_code == 409
    assert stage.souvenirs() == []
    assert client.post("/api/meeting/leave", json=owner).is_success
    owner, marks = enter(client)
    assert marks == []
    again = invoke(client, owner, monkeypatch, "memory_search", {"query":PRIVATE})
    assert not acknowledge(client, owner, again).json().get("newMarks")
    history = client.get("/api/life/history")
    assert history.is_success and "tool_activity" not in history.text and PRIVATE not in history.text


def test_memory_write_has_no_visible_stamp_until_the_note_is_visible(client, monkeypatch):
    owner, _ = enter(client)
    frames = invoke(client, owner, monkeypatch, "memory_add", {"content":PRIVATE})
    assert frames[:2] == [stage.activity("note", "started"), stage.activity("note", "pending")]
    assert memory.list_memories() == []
    assert stage.souvenirs() == []
    assert acknowledge(client, owner, frames).json()["newMarks"] == ["journal"]
    assert memory.list_memories()[0]["content"] == PRIVATE


@pytest.mark.parametrize("outcome", ["discarded","stopped"])
def test_hidden_or_retired_presentation_cannot_award_anything(client, monkeypatch, outcome):
    owner, _ = enter(client)
    frames = invoke(client, owner, monkeypatch, "memory_add", {"content": PRIVATE})
    assert acknowledge(client, owner, frames, outcome).is_success
    assert stage.souvenirs() == []
    assert client.post("/api/meeting/leave", json=owner).is_success
    assert enter(client)[1] == []


@pytest.mark.parametrize("overrides", [{"stageActivity":False},{"presentation":None}])
def test_no_new_event_for_legacy_or_headless_clients(client, monkeypatch, overrides):
    owner, _ = enter(client)
    frames = invoke(client, owner, monkeypatch, "common_time", {}, **overrides)
    assert [e["t"] for e in frames] == ["sentence","done"]


def test_real_settings_dispatch_and_its_write_receipt_are_separate(client, monkeypatch):
    owner, _ = enter(client)
    frames = invoke(client, owner, monkeypatch, "settings_update", {"avatarId":"momo-k2"})
    assert [e["t"] for e in frames] == ["tool_activity","tool_activity","settings_changed","sentence","done"]
    assert frames[1] == stage.activity("tune", "changed")
    assert acknowledge(client, owner, frames).json()["newMarks"] == ["tune"]


def test_search_miss_and_duplicate_add_are_not_successes(client, monkeypatch):
    owner, _ = enter(client)
    empty = invoke(client, owner, monkeypatch, "memory_search", {"query": PRIVATE})
    assert empty[1] == stage.activity("recall","empty")
    assert acknowledge(client, owner, empty).is_success
    memory.add_memory(PRIVATE)
    duplicate = invoke(client, owner, monkeypatch, "memory_add", {"content":PRIVATE})
    assert duplicate[1] == stage.activity("note","failed")
    assert acknowledge(client, owner, duplicate).is_success
    assert stage.souvenirs() == []


@pytest.mark.parametrize("name, kind, data, phase", [
    ("minecraft_action","play",{"accepted":True,"task":{"state":"running"}},"pending"),
    ("minecraft_action","play",{"accepted":False,"task":{"state":"completed"}},"failed"),
    ("minecraft_action","play",{"task":{"state":"failed"}},"failed"),
    ("minecraft_action","play",{"task":{"state":"completed"},"historical":True},"unconfirmed"),
    ("computer_action","sight",{"executed":True,"verified":False},"unconfirmed"),
    ("computer_observe","sight",{"ok":False, "pixelsFollow":True},"failed"),
    ("common_time","clock",{"local_24h":"2026-12-20 12:01"},"returned"),
    ("qq_send","letter",{"receipt":{"status":"unknown"}},"unconfirmed"),
    ("qq_send","letter",{"receipt":{"status":"completed"}},"returned"),
    ("settings_update","tune",{"ok":True},"returned"),
    ("history_read","recall",{"messages":[]},"empty"),
    ("unknown","tools",{"ok":True},"unconfirmed"),
    ("unknown","tools",{"error":"pretend success"},"unconfirmed"),
])
def test_false_positives_have_no_durable_side_effect(name, kind, data, phase):
    proof=stage.Proof()
    assert stage.outcome(proof,name,kind,data,changed=False,mcp_ok=None)==phase
    assert not proof.marks and not proof.wrote_note


def test_mcp_text_cannot_fake_success(monkeypatch):
    tools = mcp.ExtTools()
    tools.add_source(mcp._Source("fixture","mock", [{"name":"example","inputSchema":{"type":"object"}}]),set())
    for error in [True,False]:
        monkeypatch.setattr(mcp.hub,"call_tool",lambda *a,**k:{"isError":error,"content":[{"type":"text","text":'{"ok":true}'}]})
        with mcp.observe_call() as result:
            assert tools.call("fixture_example", {}) == '{"ok":true}'
        proof=stage.Proof()
        status=stage.outcome(proof,"fixture_example","tools",{"ok":True},changed=False,mcp_ok=result[0])
        assert status == ("failed" if error else "returned")
        assert proof.marks == (set() if error else {"tools"})


@pytest.mark.parametrize("kind, name", [("sight","screen_observe"),("play","computer_observe"),("play","minecraft_action")])
def test_observations_record_only_the_family(kind, name):
    proof=stage.Proof()
    assert stage.outcome(proof,name,kind,{"pixelsFollow":True},changed=False,mcp_ok=None,game_action="observe")=="returned"
    assert proof.marks == {kind}
    assert proof.confirm("invented",0)==[]
    assert stage.souvenirs()==[]


def test_a_restored_profile_can_only_supply_known_categories():
    for value, expected in [("bad",[]), ('["tune","tune","foreign",{}]',["tune"]),('{"play":true}',[])]:
        with db.tx() as conn:
            conn.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)",("room.firsts.v2",value))
        assert stage.souvenirs() == expected


def test_a_lost_completion_can_be_read_back_without_replaying_a_write(client, monkeypatch):
    owner, _ = enter(client)
    frames = invoke(client, owner, monkeypatch, "memory_add", {"content": PRIVATE})
    end = frames[-1]
    body = {
        **owner, "runId": end["runId"], "generation": end["generation"],
        "token": end["presentationToken"], "outcome": "completed",
        "requestId": "lost-response-1",
        "text": "".join(e["text"] for e in frames if e["t"] == "sentence"),
    }
    def post(**patch):
        return client.post("/api/meeting/presentation", json={**body, **patch})
    assert post().json()["newMarks"] == ["journal"]
    monkeypatch.setattr(stage.Proof, "confirm", lambda *args: pytest.fail("duplicate write"))
    assert post().json()["newMarks"] == ["journal"]
    assert len(memory.list_memories()) == 1
    assert post(text="altered").status_code == 409
    assert post(requestId="another-id").status_code == 409
    assert post(leaseId="other-lease").status_code == 409
    assert post(outcome="stopped").status_code == 409
    assert post(generation=end["generation"] + 1).status_code == 409
    assert client.post("/api/meeting/leave", json=owner).is_success
    new_owner, _ = enter(client)
    assert post(**new_owner).status_code == 409
    assert post().status_code == 409


def test_a_delayed_stop_receipt_cannot_pause_a_resumed_presentation(client, monkeypatch):
    owner, _ = enter(client)
    frames = invoke(client, owner, monkeypatch, "common_time", {})
    end = frames[-1]
    def post(outcome, request_id):
        return client.post("/api/meeting/presentation", json={
            **owner, "runId": end["runId"], "generation": end["generation"],
            "token": end["presentationToken"], "text": "", "outcome": outcome,
            "requestId": request_id,
        })
    for _ in range(2):
        assert post("stopped", "pause-one").is_success
        assert client.get("/api/meeting").json()["presentation"] is None
    for _ in range(2):
        assert post("resume", "return-one").is_success
    post("stopped", "pause-one")
    assert client.get("/api/meeting").json()["presentation"]["token"] == end["presentationToken"]
    assert post("stopped", "pause-two").is_success
    post("resume", "return-one")
    assert client.get("/api/meeting").json()["presentation"] is None
    assert post("resume", "return-two").is_success
    assert acknowledge(client, owner, frames).is_success


def test_busy_resume_remains_recoverable_only_while_the_paused_token_exists(client, monkeypatch):
    owner, _ = enter(client)
    frames = invoke(client, owner, monkeypatch, "common_time", {})
    assert acknowledge(client, owner, frames, "stopped").is_success
    end = frames[-1]
    body = {**owner, "runId": end["runId"], "token": end["presentationToken"],
            "outcome": "resume", "generation": end["generation"], "requestId": "one-resume"}
    with monkeypatch.context() as patch:
        patch.setattr(meeting.runtime, "active", "other-activity")
        reply = client.post("/api/meeting/presentation", json=body)
        assert reply.status_code == 409 and reply.json()["detail"] == "presentation_busy"
    assert client.post("/api/meeting/presentation", json=body).is_success
    assert acknowledge(client, owner, frames).is_success
    stale = client.post("/api/meeting/presentation", json={**body, "requestId": "other-resume"})
    assert stale.status_code == 409 and stale.json()["detail"] != "presentation_busy"


@pytest.mark.parametrize("details, expected", [
    ({"ok": False}, False), ({"error": "denied"}, False),
    ({"success": False}, False), ({"status": "rejected"}, False),
    ({"status": "queued"}, None), ({"pending": True}, None),
    ({"verified": False}, None), ("malformed", None),
    ({"status": "completed"}, True), ({"data": 32}, True),
])
def test_mcp_protocol_and_structured_result_must_agree(monkeypatch, details, expected):
    tools = mcp.ExtTools()
    tools.add_source(mcp._Source("fixture", "mock", [{"name": "example"}]), set())
    result = {"content": [{"type": "text", "text": PRIVATE}], "structuredContent": details}
    monkeypatch.setattr(mcp.hub, "call_tool", lambda *a, **k: result)
    with mcp.observe_call() as status:
        assert tools.call("fixture_example", {}) == PRIVATE
    assert status == [expected]
    proof = stage.Proof()
    phase = stage.outcome(proof, "fixture_example", "tools", PRIVATE, changed=False, mcp_ok=status[0])
    assert phase == {False: "failed", None: "unconfirmed", True: "returned"}[expected]
    assert proof.marks == ({"tools"} if expected else set())


@pytest.mark.parametrize("action, data, earned", [
    ("task", {"task": {"state": "completed"}}, False),
    ("submit", {"accepted": True, "task": {"state": "completed", "historical": True}}, False),
    ("submit", {"accepted": True, "task": {"state": "completed"}}, True),
    ("submit", {"task": {"state": "completed"}}, False),
    ("observe", {"pixelsFollow": False}, False),
    ("observe", {"pixelsFollow": True}, True),
    ("task", {"pixelsFollow": True}, False),
])
def test_only_this_visit_can_stamp_the_game_flag(action, data, earned):
    proof = stage.Proof()
    stage.outcome(proof, "minecraft_action", "play", data, changed=False, mcp_ok=None, game_action=action)
    assert proof.marks == ({"play"} if earned else set())


def test_backup_restores_only_the_marks_earned_in_that_profile(client, monkeypatch):
    # Restoring retires both the old lease and any unconfirmed presentation.
    owner, _ = enter(client)
    frames = invoke(client, owner, monkeypatch, "memory_add", {"content": PRIVATE})
    assert acknowledge(client, owner, frames).json()["newMarks"] == ["journal"]
    archive = client.get("/api/data/export")
    assert archive.status_code == 200
    later = invoke(client, owner, monkeypatch, "settings_update", {"avatarId": "momo-k2"})
    assert acknowledge(client, owner, later).json()["newMarks"] == ["tune"]
    assert stage.souvenirs() == ["journal", "tune"]
    restore = client.post("/api/data/import", content=archive.content, headers={"content-type":"application/zip"})
    assert restore.status_code == 200
    assert acknowledge(client, owner, later).status_code == 409
    assert enter(client)[1] == ["journal"]


@pytest.mark.parametrize("name, entries", [
    ("memory_search", [{"id": str(i), "content": PRIVATE} for i in range(5)]),
    ("history_read", {"messages": [{"text": PRIVATE}]}),
])
def test_candidates_are_not_evidence_of_a_correct_answer(name, entries):
    proof = stage.Proof()
    phase = stage.outcome(proof, name, "recall", entries, changed=False, mcp_ok=None)
    assert phase == "checked"
    assert not proof.marks and not proof.wrote_note


def test_a_real_edit_counts_only_once_after_the_visible_reply(client, monkeypatch):
    owner, _ = enter(client)
    note = memory.add_memory("The test begins on Sunday.")
    frames = invoke(client, owner, monkeypatch, "memory_update", {"id": note["id"], "content": PRIVATE})
    assert frames[1] == stage.activity("note", "pending")
    assert not stage.souvenirs()
    assert acknowledge(client, owner, frames).json()["newMarks"] == ["journal"]
    assert memory.list_memories()[0]["content"] == PRIVATE
    assert client.post("/api/meeting/leave", json=owner).is_success
    owner, marks = enter(client)
    assert marks == ["journal"]
    frames = invoke(client, owner, monkeypatch, "memory_add", {"content": "我们一起坐船去看海。"})
    assert acknowledge(client, owner, frames).json()["newMarks"] == []


def test_legacy_read_only_badge_does_not_claim_a_write(client, monkeypatch):
    owner, _ = enter(client)
    memory.add_memory(PRIVATE, pinned=True)
    frames = invoke(client, owner, monkeypatch, "memory_search", {"query": PRIVATE})
    assert acknowledge(client, owner, frames).is_success
    with db.tx() as conn:
        conn.execute("DELETE FROM meta WHERE key='room.firsts.v2'")
        conn.execute("INSERT OR REPLACE INTO meta VALUES('room.firsts.v1', ?)", ('["journal","play"]',))
    assert stage.souvenirs() == ["play"]
    written = invoke(client, owner, monkeypatch, "memory_add", {"content": "Please save my boat reservation."})
    assert acknowledge(client, owner, written).json()["newMarks"] == ["journal"]
    assert stage.souvenirs() == ["journal","play"]


def test_legacy_visible_writes_keep_their_stamp_without_replaying_it(client, monkeypatch):
    owner, _ = enter(client)
    written = invoke(client, owner, monkeypatch, "memory_add", {"content": PRIVATE})
    assert acknowledge(client, owner, written).is_success
    with db.tx() as conn:
        conn.execute("DELETE FROM meta WHERE key='room.firsts.v2'")
        conn.execute("INSERT OR REPLACE INTO meta VALUES('room.firsts.v1', ?)", ('["journal","play"]',))
    assert stage.souvenirs() == ["journal","play"]
