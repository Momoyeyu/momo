import io
import json
from contextlib import contextmanager

import pytest
from PIL import Image

from app.core import db
from app.services import capability, checkpoint, dialogue_input, memory, vision
from app.services.coordinator import Coordinator, current_run
from app.services.social import social
from conftest import configured_native_social, set_qq_owner


def begin(rid, question, *, source="meeting", audience="owner"):
    with checkpoint.audience_scope(audience):
        assert checkpoint.begin_turn(question, checkpoint.generation(), db.now_iso(), run_id=rid, source=source)


def complete(rid, answer, *, audience="owner"):
    with checkpoint.audience_scope(audience):
        gen = checkpoint.generation()
        at = db.query("SELECT at FROM runs WHERE id=?", (rid,))[0]["at"]
        assert checkpoint.append_sentence(answer, gen, at)
        assert checkpoint.acknowledge(rid, answer, gen)
        checkpoint.finish_turn(gen, at)


@contextmanager
def admitted(rid, audience="owner"):
    token = current_run.set(rid)
    try:
        with checkpoint.audience_scope(audience):
            yield
    finally:
        current_run.reset(token)


def lookup(**args):
    result = capability.run_call({"id":"lookup", "function":{"name":"history_read", "arguments":json.dumps(args)}})
    return json.loads(result["content"])


def test_lookup_pages_visible_rows_including_pre_summary_and_searches_full_excerpt():
    begin("old", "large " + "x" * 2000 + " 夜航密码")
    complete("old", "旧回答")
    begin("recent", "Did we see it?")
    complete("recent", "Visible yes. Hidden tail.")
    with db.tx() as conn:
        conn.execute("UPDATE messages SET display_text='Visible yes.' WHERE run_id='recent' AND role='assistant'")
        conn.execute("UPDATE sessions SET summary_cursor=40 WHERE id=?", (db.LIVE_ID,))
    begin("current", "Not history yet.")
    begin("future", "future match")
    complete("future", "future answer")
    with admitted("current"):
        page = lookup(limit=2)
        assert [m["text"] for m in page["messages"]] == ["Did we see it?", "Visible yes."]
        assert page["hasMore"] and page["nextBeforeSeq"] == page["messages"][0]["seq"]
        older = lookup(beforeSeq=page["nextBeforeSeq"])
        assert older["messages"][-1]["text"] == "旧回答"
        assert not older["hasMore"]
        match, = lookup(query="夜航密码")["messages"]
        assert "夜航密码" in match["text"] and match["truncated"] and len(match["text"]) == 768
        assert lookup(query="Hidden tail.")["messages"] == []
        assert lookup(query="future")["messages"] == []
        assert lookup(query="Not history")["messages"] == []
        for args in ({"limit":10000}, {"limit":True}, {"beforeSeq":-1}, {"audience":"owner"}, {"beforeSeq":10**30}):
            assert "error" in lookup(**args)
    assert "error" in lookup()


def test_forgotten_introduction_hidden_and_failed_turns_are_excluded(monkeypatch):
    monkeypatch.setattr("app.services.intro.restricted", lambda: False)
    for rid in ("forgotten", "first-meeting", "failed", "not-shown", "normal"):
        begin(rid, rid)
        complete(rid, rid + " answer")
    with db.tx() as c:
        c.execute("INSERT INTO suppressed_sources SELECT event_id,? FROM messages WHERE run_id='forgotten' AND role='assistant'", (db.now_iso(),))
        c.execute("INSERT INTO intro_runs VALUES('first-meeting')")
        c.execute("UPDATE runs SET status='failed' WHERE id='failed'")
        c.execute("UPDATE messages SET visible=0 WHERE run_id='not-shown'")
    begin("read", "find old data")
    with admitted("read"):
        assert [m["text"] for m in lookup()["messages"]] == ["normal","normal answer"]


def picture(run_id, audience, scope):
    buf = io.BytesIO()
    Image.new("RGB", (8, 8), "#bcada1").save(buf, "PNG")
    image_id = vision.store(buf.getvalue(), audience=audience, scope=scope)["id"]
    vision.bind(run_id, [image_id], audience)
    return image_id


def test_lookup_only_returns_current_canvas_links_and_pinned_memories_are_searchable(monkeypatch):
    monkeypatch.setattr(vision, "enabled", lambda *args: True)
    begin("old", "picture")
    good = picture("old", "owner", {})
    deleted = picture("old", "owner", {})
    vision.remove_image(deleted)
    complete("old", "answer")
    begin("read", "which picture?")
    memory.add_memory("喜欢薄荷绿", pinned=True)
    with admitted("read"):
        entry, = lookup(query="picture")["messages"]
        assert entry["imageIds"] == [good]
        assert json.loads(capability.execute_tool("image_read", {"imageId":good})) == {"imageId":good}
        assert "error" in json.loads(capability.execute_tool("image_read", {"imageId":deleted}))
        assert "薄荷绿" in capability.execute_tool("memory_search", {"query":"薄荷绿"})
    with memory.audience_scope("another"):
        assert "薄荷绿" not in capability.execute_tool("memory_search", {"query":"薄荷绿"})


@pytest.mark.usefixtures("enabled_qq_mod")
def test_qq_group_and_owner_dm_are_exact_to_channel_account_and_allowed_sender(monkeypatch):
    monkeypatch.setattr(vision, "enabled", lambda *args: True)
    configured_native_social(social, permissions={"groups":True}, groupAllowlist=[{"peerId":"60001"}],
                             allowlistEnabled=True, allowlist=[{"peerId":"20002"}])
    set_qq_owner(social, "20002")
    account = social._account("qq")
    core = Coordinator()
    group, private = "group:60001","20002"
    group_audience = social._audience(account, group)

    def incoming(peer, text, answer=None, *, remote_self="10001", sender="20002"):
        audience = social._audience(account, peer)
        item = core.enqueue("qq", account["accountId"], db.new_id(), text, self_id=remote_self, peer_id=peer,
                            sender_id=sender, audience=audience, policy_revision=str(account["policyRevision"]),
                            qq_metadata={"nickname":"Guest", "groupCard":"Tester"})
        begin(item["run_id"], text, source="qq", audience=audience)
        if answer:
            complete(item["run_id"], answer, audience=audience)
        return item["run_id"]

    begin("local","local private history")
    local_pic = picture("local","owner",{})
    complete("local","local reply")
    incoming(group,"correct group","group reply")
    incoming(group,"other native identity","wrong",remote_self="99991")
    incoming(group,"disallowed sender","wrong",sender="40004")
    voice_run = incoming(private, "owner private history", "private reply")
    dialogue_input.voice_schema()
    with db.tx() as c:
        scope = dict(source="qq", accountId=account["accountId"], selfId="10001", peerId=private)
        c.execute("INSERT INTO dialogue_voice VALUES(?,?,?,?,?,?,?)",
                  ("clip",voice_run,"voice","owner",json.dumps(scope),b"","spoken marker"))
        c.execute("INSERT INTO dialogue_voice VALUES(?,?,?,?,?,?,?)",
                  ("denied",voice_run,"other","owner",json.dumps({**scope,"peerId":group}),b"","hidden speech"))
    reader = incoming(group,"lookup")
    with admitted(reader, group_audience):
        messages = lookup()["messages"]
        assert [m["text"] for m in messages] == ["correct group","group reply"]
        assert messages[0]["sender"]["qqId"] == "20002"
    reader = incoming(private,"lookup")
    with admitted(reader):
        assert [m["text"] for m in lookup()["messages"]] == ["owner private history\nspoken marker","private reply"]
        assert len(lookup(query="spoken marker")["messages"]) == 1
        assert lookup(query="hidden speech")["messages"] == []
        assert "error" in json.loads(capability.execute_tool("image_read", {"imageId":local_pic}))
        social.put("qq", {"allowlist":[]})
        assert "error" in lookup()
    begin("local-read", "lookup")
    with admitted("local-read"):
        assert [m["text"] for m in lookup()["messages"]] == ["local private history","local reply"]

def test_retry_and_generation_do_not_reveal_withdrawn_inputs():
    begin("origin", "prior request")
    complete("origin", "old response")
    gen = checkpoint.generation()
    assert checkpoint.begin_turn("prior request", gen, db.now_iso(), run_id="retry", retry_of="origin")
    with admitted("retry"):
        assert lookup()["messages"] == []
        with db.tx() as c:
            c.execute("UPDATE sessions SET generation=generation+1 WHERE id=?", (db.LIVE_ID,))
        assert "error" in lookup()

def test_utf8_page_cap_keeps_newest_full_matches_and_pages_all_older_hits():
    from app.services.dialogue_history import MAX_PAGE_BYTES

    keyword = "蓝鲸" * 80
    for i in range(12):
        begin(f"entry-{i}", "近況🍊" * 500 + keyword)
        complete(f"entry-{i}", "ok")
    begin("retrieve", "lookup")
    found = []
    with admitted("retrieve"):
        args = {"query": keyword, "limit": 12}
        while True:
            page = lookup(**args)
            assert len(json.dumps(page, ensure_ascii=False).encode("utf-8")) <= MAX_PAGE_BYTES
            seqs = [m["seq"] for m in page["messages"]]
            assert seqs and seqs == sorted(seqs) and len(seqs) < 12
            assert all(keyword in m["text"] and m["truncated"] for m in page["messages"])
            if found:
                assert max(seqs) < min(found)
            found.extend(seqs)
            if not page["hasMore"]:
                assert page["nextBeforeSeq"] is None
                break
            assert page["nextBeforeSeq"] == min(seqs)
            args["beforeSeq"] = page["nextBeforeSeq"]
    assert sorted(found) == list(range(0, 24, 2))


def test_undeclared_history_tool_denied_during_intro(monkeypatch):
    begin("origin", "private marker")
    complete("origin", "answer")
    begin("current-intro", "hello")
    monkeypatch.setattr("app.services.intro.restricted", lambda: True)
    with admitted("current-intro"):
        assert "error" in lookup()

@pytest.mark.usefixtures("enabled_qq_mod")
def test_maximal_single_qq_hit_includes_names_images_and_match_under_byte_cap():
    from app.services.dialogue_history import MAX_PAGE_BYTES

    account = configured_native_social(social)
    peer = '20002'
    audience = social._audience(account, peer)
    core = Coordinator()
    scope = dict(source="qq", accountId=account["accountId"], selfId=account["expectedSelfId"], peerId=peer)

    def message(text):
        item = core.enqueue("qq", scope["accountId"], db.new_id(), text, self_id=scope["selfId"],
                            peer_id=peer, sender_id=peer, audience=audience,
                            policy_revision=account["policyRevision"],
                            qq_metadata=dict.fromkeys(("nickname","remark","groupCard"), "\x01" * 160))
        begin(item["run_id"], text, source="qq", audience=audience)
        return item["run_id"]

    keyword = "需要确认" * 40
    origin = message("\x02" * 1500 + keyword + "\x02" * 1500)
    ids = [picture(origin, audience, scope) for _ in range(4)]
    complete(origin, "ack", audience=audience)
    with admitted(message("search"), audience):
        page = lookup(query=keyword)
        assert len(json.dumps(page, ensure_ascii=False).encode("utf-8")) <= MAX_PAGE_BYTES
        entry, = page["messages"]
        assert keyword in entry["text"] and entry["imageIds"] == ids
        assert entry["sender"]["qqId"] == peer and not page["hasMore"]
