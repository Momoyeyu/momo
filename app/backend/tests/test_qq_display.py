"""QQ UI labels must never change what a player wrote or what the model sees."""
import json

import pytest

from app.core import db
from app.services import checkpoint, delivery_ledger, message_display, phone, qq_context
from app.services.coordinator import runtime


@pytest.fixture(autouse=True)
def account(monkeypatch, tmp_path):
    runtime.schema()
    monkeypatch.setattr(phone.mods, "integration_root", lambda _: tmp_path)
    monkeypatch.setattr(phone.social, "get", lambda _: {"accountId":"fixture", "expectedSelfId":"10001", "enabled":True})
    monkeypatch.setattr(phone.qq_names.cache, "resolve", lambda *a, **kw: ("momo", {}))


def receive(body, display, **metadata):
    return runtime.enqueue("qq", "fixture", db.new_id(), body, peer_id="20002", sender_id="20002",
                           self_id="10001", display_text=display, qq_metadata=metadata)


def send(action, args, *, native=None, status="completed"):
    payload = delivery_ledger._command_payload("channels.action", {
        "pluginId":"momo-qq", "accountId":"fixture", "selfId":"10001", "peerId":"20002",
        "action":action, "arguments":native or args, "authorizationArguments":args,
    })
    with db.tx() as conn:
        conn.execute("INSERT INTO outbox VALUES (?,?,?,?,?,?,?)",
                     (db.new_id(), db.new_id(), 1, status, json.dumps(payload), None, db.now_iso()))
    return payload


def test_labels_survive_history_reloads_without_reaching_the_model():
    name = "夜 [QQ表情包]"
    text = "Hi, [回复引用] {name} $&"
    raw = "[QQ回复引用]" + text
    typed = [{"type":"quote"}, text]
    metadata = {"nickname":name, "parts":[{"type":"quote", "messageId":"71"}, {"type":"text","text":text}]}
    row = receive(raw, {"text":raw,"parts":typed}, **metadata)
    assert checkpoint.begin_turn(raw,checkpoint.generation(),db.now_iso(),run_id=row["run_id"],source="qq")
    record, = checkpoint.history_page()["messages"]
    assert record["displayParts"] == typed and record["text"] == raw
    snapshot = phone.snapshot("20002")
    assert snapshot["messages"][0]["displayParts"] == snapshot["conversations"][0]["previewParts"] == typed
    assert snapshot["messages"][0]["speakerName"] == name
    assert row["text"] == row["display_text"] == raw
    assert qq_context.envelope({},row) == qq_context.envelope({}, {**row,"qq_metadata":json.dumps(metadata)})
    model, = message_display.project(db.query("SELECT * FROM messages WHERE run_id=?", (row["run_id"],)), for_model=True)
    assert model["text"] == raw and "displayParts" not in model


def test_previews_follow_the_newest_confirmed_message_without_borrowing_old_labels():
    row = receive("qq", {"text":"[QQ表情包]","parts":[{"type":"sticker"}]})
    send("message.send", {"parts":[{"type":"sticker","stickerId":"not-a-label"}]}, status="unknown")
    assert len(phone.snapshot("20002")["messages"]) == 1
    with db.tx() as conn:
        checkpoint._insert(conn, "assistant", "[QQ表情包]", db.now_iso(), row["run_id"], source="qq", visible=True)
    preview, = phone.snapshot()["conversations"]
    assert "previewParts" not in preview and preview["preview"] == "[QQ表情包]"
    payload = send("message.send", {"parts":[{"type":"forward_single","messageId":"secret-id"}]})
    assert "secret-id" not in json.dumps(payload)
    assert phone.snapshot()["conversations"][0]["previewParts"] == [{"type":"forward_single"}]
    send("private.send", {"text":"[QQ表情包]"})
    latest = phone.snapshot("20002")
    assert "previewParts" not in latest["conversations"][0]
    assert "displayParts" not in latest["messages"][-1]


@pytest.mark.parametrize("kind", ["attachment","sticker","face","voice","video","quote","mention","forward","forward_single"])
def test_outgoing_message_labels_omit_opaque_handles(kind):
    part = {"type":kind, "faceId":0, "mediaId":"internal", "messageId":"internal", "stickerId":"internal"}
    expected = {"type":kind}
    if kind == "face":
        expected["id"] = "0"
    payload = send("message.send", {"parts":[part]})
    assert "internal" not in json.dumps(payload)
    snapshot = phone.snapshot("20002")
    assert snapshot["messages"][0]["displayParts"] == snapshot["conversations"][0]["previewParts"] == [expected]


def test_file_name_and_numeric_text_do_not_become_labels_or_leak_attachment_data():
    name = "计划 [QQ表情包] {name} $&.pdf"
    payload = send("media.send", {"mediaId":"private-handle"},
                   native={"mime":"application/pdf", "name":name, "dataBase64":"private-bytes"})
    assert "private-" not in json.dumps(payload)
    snapshot = phone.snapshot("20002")
    assert snapshot["messages"][0]["displayParts"] == [{"type":"file","detail":name}]
    assert snapshot["conversations"][0]["previewParts"] == [{"type":"file","detail":name}]
    invalid = send("media.send", {}, native={"name":"/private/folder/file.txt"})
    assert "private" not in json.dumps(invalid)


def test_legacy_rows_need_evidence_and_truncated_text_is_not_reconstructed():
    raw = "[QQ回复引用] [QQ表情包]"
    receive(raw,raw)
    receive(raw,raw,parts=[{"type":"quote","nativeType":7},{"type":"text","nativeType":1,"text":" [QQ表情包]"}])
    receive(raw,raw,parts=[{"type":"quote","nativeType":7},{"type":"truncated"}])
    messages = phone.snapshot("20002")["messages"]
    assert len(messages) == 3
    assert "displayParts" not in messages[0]
    assert messages[1]["displayParts"] == [{"type":"quote"}, " [QQ表情包]"]
    assert "displayParts" not in messages[2]
    assert all(item["text"] == raw for item in messages)


def test_bad_presentation_never_loses_a_valid_message_or_expands_the_preview():
    for bad in [42, [None], ["x" * 16001], [{"type":"file","detail":"x"*16001}], [1] * 258]:
        text, metadata = message_display.unpack({"text":"verbatim", "parts":bad}, {"nickname":"Rain"})
        assert (text,metadata) == ("verbatim", {"nickname":"Rain"})
    receive("hello", {"text":"hello", "parts":[{"type":"file","dataBase64":"secret","detail":"a"*600}, "tail"]})
    snapshot = phone.snapshot("20002")
    assert snapshot["conversations"][0]["previewParts"] == [{"type":"file","detail":"a"*120}]
    assert snapshot["messages"][0]["displayParts"] == [{"type":"file","detail":"a"*600}, "tail"]
    assert "secret" not in json.dumps(snapshot)


def test_early_media_metadata_and_older_plain_messages_do_not_collide():
    assert message_display.display_parts({"parts":[{"type":"image","elementId":"1"}]}) == [{"type":"image"}]
    assert message_display.display_parts({"parts":[{"type":"text","text":"[图片]"}]}) is None
    assert message_display.display_parts({"parts":[None]}) is None
    assert message_display.display_parts({}) is None


def test_http_cursor_seeks_only_confirmed_sends_in_one_bound_chat():
    from fastapi.testclient import TestClient
    from app.main import app

    sent = []
    with db.tx() as conn:
        def insert(peer, text, status="completed"):
            payload = {"action":"message.send", "accountId":"fixture", "selfId":"10001", "peerId":peer,
                       "displayText":text, "displayParts":[{"type":"sticker"},text]}
            conn.execute("INSERT INTO outbox VALUES(?,?,1,?,?,NULL,?)",
                         ("cmd:"+text,"run",status,json.dumps(payload),"same-time"))
        for i in range(77):
            sent.append(str(i))
            insert("20002", str(i))
        insert("20002", "failed", "failed")
        insert("20003", "another")
    client = TestClient(app)
    params = {"app":"momo-qq","peer":"20002"}
    messages = []
    for _ in range(3):
        response = client.get("/api/phone", params=params)
        assert response.status_code == 200
        view = response.json()
        assert len(view["messages"]) <= 30
        assert view["conversations"][0]["preview"] in {"76", "another"}
        messages[:0] = [m["displayParts"][1] for m in view["messages"]]
        if not view["hasMore"]:
            break
        assert view["nextBefore"] == 0
        params.update(before=view["nextBefore"], beforeSend=view["nextOutgoing"])
    assert messages == sent
    assert not view["hasMore"]
    assert not client.get("/api/phone", params={**params, "beforeSend":"cmd:another"}).json()["messages"]
    assert not client.get("/api/phone", params={**params, "beforeSend":"cmd:failed"}).json()["messages"]


def test_log_shows_only_accepted_tool_sends_bound_to_the_current_qq_turn():
    incoming = receive("Send a sticker", "Send a sticker")
    run = incoming["run_id"]
    assert checkpoint.begin_turn(incoming["text"], checkpoint.generation(), incoming["at"], run_id=run,source="qq")
    payload = delivery_ledger._command_payload("channels.action",{
        "accountId":"fixture","selfId":"10001","peerId":"20002","pluginId":"momo-qq",
        "action":"message.send","authorizationArguments":{"parts":[{"type":"sticker","stickerId":"secret"}]},
    })
    ok = {"deliveryStatus":"provider_accepted","externalMessageId":"confirmed"}
    with db.tx() as conn:
        def append(command, fields=None, receipt=ok, status="completed"):
            conn.execute("INSERT INTO outbox VALUES (?,?,?,?,?,?,?)", (
                command,run,1,status,json.dumps(payload | (fields or {})), json.dumps(receipt),db.now_iso()))
        append("wrong-peer",{"peerId":"group:20002"})
        append("wrong-account",{"selfId":"other"})
        append("unconfirmed",receipt={})
        append("unknown",status="unknown")
        append("sticker")
        append("face",{"displayText":"[QQ表情 #14]", "displayParts":[{"type":"face","id":"14"}]},
               receipt={**ok, "externalMessageId":"confirmed-2"})
        checkpoint._insert(conn,"assistant","Here!",db.now_iso(),run,source="qq",visible=True)
    page = checkpoint.history_page(limit=1)
    assert [m["text"] for m in page["messages"]] == ["Here!"]
    first = checkpoint.history_page(before_seq=page["nextBefore"],limit=1)
    assert not first["hasMore"]
    question, sticker, face = first["messages"]
    assert sticker["displayParts"] == [{"type":"sticker"}] and face["displayParts"] == [{"type":"face","id":"14"}]
    assert question["role"] == "user" and sticker["role"] == face["role"] == "assistant"
    assert sticker["senderId"] == "10001" and sticker["peerId"] == "20002"
    assert len({m["eventId"] for m in first["messages"]}) == 3
    assert checkpoint.live_messages() == first["messages"] + page["messages"]
    assert [m["text"] for m in db.query("SELECT text FROM messages WHERE run_id=? ORDER BY seq",(run,))] == [
        incoming["text"],"Here!"]
    assert "secret" not in json.dumps(first)


def test_log_tool_sends_follow_the_original_question_when_a_retry_is_rebound():
    row = receive("hey", "hey")
    assert checkpoint.begin_turn("hey",checkpoint.generation(),row["at"],run_id=row["run_id"],source="qq")
    payload = delivery_ledger._command_payload("channels.action",{
        "accountId":"fixture","selfId":"10001","peerId":"20002","pluginId":"momo-qq",
        "action":"private.send","arguments":{"text":"[QQ表情包]"},
    })
    with db.tx() as conn:
        conn.execute("UPDATE inbox SET retry_of=run_id, run_id='retry' WHERE id=?", (row["id"],))
        conn.execute("INSERT INTO outbox VALUES('late','retry',1,'unknown',?,NULL,?)",
                     (json.dumps(payload),db.now_iso()))
    assert len(checkpoint.live_messages()) == 1
    delivery_ledger.apply_receipt({"runId":"retry","commandId":"late","status":"completed",
                                   "deliveryStatus":"provider_accepted","externalMessageId":"81"})
    question, sent = checkpoint.live_messages()
    assert sent["displayParts"] == ["[QQ表情包]"] and sent["text"] == "[QQ表情包]"
    assert sent["seq"] == question["seq"] and sent["runId"] == row["run_id"]
    assert len(db.query("SELECT * FROM messages WHERE role='assistant'")) == 0
