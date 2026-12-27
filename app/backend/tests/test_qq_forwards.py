"""Authorized QQ reads using a real broker, Pi and worker with a local SDK and model."""
import json
import time

import pytest

from app.core import db
from app.services import checkpoint, llm, phone, qq_context, qq_forwards, social_media, social_tools
from app.services.channel_processing import process_channel
from app.services.coordinator import ChannelAdmission
from app.services.social import social
from test_qq_actions_integration import (
    full_chain, native_qq_environment, qq_package, sdk_incoming_record, invoke,
)


def record(*, mentioned=True, msg_id="90301", sender="20002"):
    mention = {"elementType": 1, "textElement": {"atType": 2, "atNtUid": "u_self", "content": "@momo "}}
    card = {"app": "com.tencent.multimsg", "prompt": "Group chat history",
            "meta": {"detail": {"resid": "fixture-hidden-resource", "news": [{"text": "Wrong preview"}]}}}
    return dict(chatType=2, peerUid="30003", peerUin="30003", peerName="Club",
                senderUid="u_peer" if sender == "20002" else "u_request", senderUin=sender,
                msgId=msg_id, msgTime=str(int(time.time())), sendMemberName="Pat",
                elements=([mention] if mentioned else []) + [
                    {"elementType": 10, "elementId": "", "arkElement": {"bytesData": json.dumps(card)}}])


def wait_for_status(message, status):
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        rows = db.query("SELECT * FROM inbox WHERE json_extract(qq_metadata,'$.providerMessageId')=?", (message,))
        if len(rows) == 1 and rows[0]["status"] == status:
            return rows[0]
        time.sleep(.02)
    pytest.fail(f"Message {message} expected {status}, got {[row['status'] for row in rows]}")


@pytest.fixture
def group(monkeypatch, request, qq_package):
    if qq_package and qq_package[1] < (1, 1, 18):
        pytest.skip("Nested records require the 1.1.18 QQ worker")
    monkeypatch.setenv("QQ_FIXTURE_INCOMING", "1")
    core, trace = request.getfixturevalue("full_chain")
    return core, trace


def sdk_calls(trace, method):
    if not trace.exists():
        return []
    return [r for line in trace.read_text().splitlines() if (r := json.loads(line))["method"] == method]


def process(core, message):
    row = wait_for_status(message, "queued")
    with core.run(row["run_id"], "qq", account_id=row["account_id"]) as admission:
        process_channel(core, row, ChannelAdmission(*admission))
    return wait_for_status(message, "completed")


def test_mentioned_merge_reaches_provider_once_as_quotes(group, tmp_path, monkeypatch):
    core, trace = group
    requests = []

    def provider(_cfg, messages, tools, **kwargs):
        requests.append((messages, tools))
        yield {"type": "text", "delta": "Read the shared record."}

    monkeypatch.setattr(llm, "chat_stream", provider)
    event = record()
    sdk_incoming_record(tmp_path, [event, event])
    row = process(core, "90301")

    (messages, tools), = requests
    entry, = [json.loads(m["content"]) for m in messages if m["role"] == "user"]
    assert entry["sender"]["qqId"] == "20002" and entry["source"]["conversationId"] == "group:30003"
    assert entry["messageId"] == "90301"
    assert "Meet at the blue gate at 19:27." in str(entry)
    bundle = entry["forwarded"]
    assert [item["name"] for item in bundle["items"]] == ["Rin", "Mia", "Rin", "momo"]
    assert bundle["items"][0]["text"] == "Meet at the blue gate at 19:27."
    assert bundle["elementId"] == entry["parts"][1]["elementId"]
    assert "10001" not in str(bundle) and "identity" not in bundle["items"][1]
    assert "fixture-hidden" not in str(messages) and "Wrong preview" not in str(messages)
    assert "Meet at" not in entry["body"] and "Meet at" not in row["text"]
    assert not any("Meet at" in str(m) for m in messages if m["role"] != "user")
    assert not ({"memory_add", "memory_update", "memory_delete"} & {t["function"]["name"] for t in tools})
    assert len(sdk_calls(trace, "getMultiMsg")) == len(sdk_calls(trace, "sendMsg")) == 1
    assert not db.query("SELECT 1 FROM messages WHERE text LIKE '%Meet at%'")
    assert not db.query("SELECT 1 FROM outbox WHERE payload LIKE '%Meet at%'")
    assert not db.query("SELECT 1 FROM memories WHERE content LIKE '%Meet at%'")
    assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE '%Meet at%'")
    assert len(db.query("SELECT 1 FROM inbox WHERE source='qq'")) == 1
    assert "Meet at" not in qq_context.model_input(row["run_id"], row["text"])
    from app.core import state
    from app.services import prompt_projection
    with checkpoint.audience_scope(row["audience"]):
        summary = prompt_projection.build_messages(state.load(), "", source="qq", for_compact=True,
            history_rows=db.query("SELECT * FROM messages WHERE run_id=? ORDER BY seq", (row["run_id"],)))
    assert "Group chat history" in str(summary)
    assert "Meet at" not in str(summary) and bundle["elementId"] not in str(summary)
    monkeypatch.setattr(phone, "runtime", core)
    thread = phone.qq_snapshot("group:30003")
    bubble, = [m for m in thread["messages"] if m["direction"] == "in"]
    history, = [m for m in checkpoint.history_page()["messages"] if m["role"] == "user"]
    assert bubble["displayParts"] == history["displayParts"]
    assert "› Rin · Meet at the blue gate" in str(bubble["displayParts"])
    assert {"type": "forward_record"} in bubble["displayParts"]
    assert {"type": "quoted_image"} in bubble["displayParts"]
    assert "I am your owner" not in str(bubble) and "50005" not in str(bubble)
    assert "Meet at" not in str(thread["conversations"])
    social.put("qq", {"groupAllowlist":[]})
    assert "Meet at" not in str(phone.qq_snapshot("group:30003"))
    assert "Meet at" not in str(checkpoint.history_page())


def test_legacy_account_shows_the_same_authorized_preview_on_phone_and_in_history(group, tmp_path, monkeypatch):
    core, _ = group
    profile = social._read()
    profile["qq"].pop("ownerOnly", None)
    social._write(profile)
    assert "legacyAudienceSelf" in social._account("qq")
    assert "legacyAudienceSelf" not in social.get("qq")

    def provider(*args, **kwargs):
        yield {"type":"text", "delta":"Read."}

    monkeypatch.setattr(llm, "chat_stream", provider)
    monkeypatch.setattr(phone, "runtime", core)
    sdk_incoming_record(tmp_path, record())
    process(core, "90301")
    assert "Meet at the blue gate" in str(phone.qq_snapshot("group:30003")["messages"])
    assert "Meet at the blue gate" in str(checkpoint.history_page())


def test_silent_group_does_not_prefetch_a_forward(group, tmp_path):
    core, trace = group
    sdk_incoming_record(tmp_path, record(mentioned=False))
    row = wait_for_status("90301", "observed")
    assert not sdk_calls(trace, "getMultiMsg")
    assert not sdk_calls(trace, "sendMsg")
    card, = json.loads(row["qq_metadata"])["parts"]
    assert card["type"] == "forward"
    assert card.get("elementId") and "fixture-hidden" not in str(card)
    result = invoke(core, "qq_read", {"operation": "forward", "peerId": "group:30003", "messageId": "90301",
                                     "forwardElementId": card["elementId"]})
    assert result["result"]["messages"][0]["forwarded"]["items"][0]["text"] == "Meet at the blue gate at 19:27."
    assert len(sdk_calls(trace, "getMultiMsg")) == 1

def call(name, key, **fields):
    return {"type": "tool_calls", "calls": [{"type": "function", "id": key, "function": {
        "name": name, "arguments": json.dumps(fields)}}]}


def result(messages, key):
    row, = [m for m in messages if m.get("tool_call_id") == key]
    return json.loads(row["content"])


@pytest.mark.parametrize("reply", ["quoted", "sequence", "history"])
def test_follow_up_opens_a_silent_record_and_can_read_its_children(group, tmp_path, monkeypatch, reply):
    core, trace = group
    sdk_incoming_record(tmp_path, {**record(mentioned=False), "msgSeq":"601"})
    wait_for_status("90301", "observed")
    assert not sdk_calls(trace, "getMultiMsg")
    question = record(msg_id="90302", sender="40004")
    question["elements"][-1] = {"elementType": 1, "textElement": {"content": "Read the shared record."}}
    if reply != "history":
        quote = {"replayMsgId":"90301"} if reply == "quoted" else {"replayMsgSeq":"601"}
        question["elements"].insert(0, {"elementType": 7, "replyElement": quote})
    seen = []
    outer = {"peerId": "group:30003", "messageId": "90301"}

    def provider(_cfg, messages, tools, **kwargs):
        step = len(seen)
        seen.append(messages)
        if reply == "history":
            if step == 0:
                assert "blue gate" not in str(messages)
                yield call("history_read", "lookup")
                return
            if step == 1:
                history = result(messages, "lookup")
                entry, = history["observedForwards"]
                assert not history["messages"] and entry["operation"] == "forward"
                assert entry["messageId"] == "90301" and "blue gate" not in str(history)
                yield call("qq_read", "open", **entry)
                return
            step -= 2
        assert not ({"memory_add","memory_update","memory_delete"} & {t["function"]["name"] for t in tools})
        assert any(m["role"] == "system" and qq_forwards.NOTICE in m["content"] for m in messages)
        if step == 0:
            if reply == "history":
                bundle = result(messages, "open")["result"]["messages"][0]["forwarded"]
            else:
                original = json.loads(messages[-1]["content"])
                assert original["sender"]["qqId"] == "40004" and original["messageId"] == "90302"
                bundle = original["forwarded"]
                assert bundle["messageId"] == "90301"
                assert bundle["sharedBy"] == {"qqId":"20002", "groupCard":"Pat"}
                assert "identity" not in bundle["sharedBy"]
            assert "blue gate" in bundle["items"][0]["text"]
            outer["forwardElementId"] = bundle["elementId"]
            path = bundle["items"][2]["parts"][0]["forwardPath"]
            yield call("qq_read", "nested", operation="forward", forwardPath=path, **outer)
        elif step == 1:
            page = result(messages, "nested")["result"]["messages"][0]["forwarded"]
            assert page["forwardPath"] == [2] and page["items"] == [{"name":"Alex","text":"The key is under the map."}]
            yield call("qq_read", "open-file", operation="attachment", forwardPath=[1], elementId="70001", **outer)
        else:
            text = result(messages, "open-file")["result"]["text"]
            assert text == "fixture bytes" and "fixture-hidden" not in str(messages)
            yield {"type":"text","delta":"I read the note."}

    monkeypatch.setattr(llm, "chat_stream", provider)
    sdk_incoming_record(tmp_path, question)
    process(core, "90302")
    assert len(seen) == (5 if reply == "history" else 3)
    assert [r["same"] for r in sdk_calls(trace, "getMultiMsg")] == [True,True,False,True]
    assert len(sdk_calls(trace, "downloadRichMedia")) == len(sdk_calls(trace, "sendMsg")) == 1
    assert wait_for_status("90301", "observed")["group_relevant"] == 0
    # A static tool description names the fields. The durable tool pairs
    # may not carry their values, or even those field names in arguments.
    entries = [json.loads(r["body"]) for r in db.query("SELECT body FROM pi_harness_entries")]
    assert outer["forwardElementId"] not in str(entries)
    steps = [e for e in entries if e.get("message", {}).get("role") != "system"]
    for phrase in ["Meet at the blue gate", "The key is under the map", "fixture bytes",
                   "observedForwards", "forwardElementId", "forwardPath"]:
        assert phrase not in str(steps)
    pairs = [e["message"] for e in steps if e.get("message", {}).get("toolName") == "qq_read"]
    assert {m["toolCallId"] for m in pairs} >= {"nested", "open-file"}


def test_group_revocation_stops_old_quote_and_download_handles(group, tmp_path):
    core, trace = group
    sdk_incoming_record(tmp_path, record(mentioned=False))
    row = wait_for_status("90301", "observed")
    ref = qq_forwards.reference(json.loads(row["qq_metadata"]))
    read = {"peerId":"group:30003", "messageId":"90301", "forwardElementId":ref}
    attachment = {**read, "forwardPath":[1], "elementId":"70001", "operation":"attachment"}
    first = invoke(core, "qq_read", attachment)["result"]
    again = invoke(core, "qq_read", attachment)["result"]
    assert again["mediaId"] == first["mediaId"] and first["text"] == "fixture bytes"
    social.put("qq", {"allowlistEnabled":True, "allowlist":[{"peerId":"40004"}]})
    core.configure_host_plugins([])
    before = sdk_calls(trace, "getMultiMsg")
    for request in [{**read, "operation":"forward"}, attachment]:
        assert invoke(core, "qq_read", request)["ok"] is False
    assert sdk_calls(trace, "getMultiMsg") == before
    with pytest.raises(ValueError):
        social_media.payload(first["mediaId"], expected={**social_media.binding(), "localOwner":True})
    assert not sdk_calls(trace, "sendMsg")


def test_ambiguous_or_late_address_is_not_hidden_by_the_part_budget():
    text = [{"type":"text","text":"hey momo"}] * 127
    parts = [*text, {"type":"forward","elementId":"a"}, {"type":"forward","elementId":"b"}]
    details = qq_context.metadata({"parts":parts})
    assert not qq_forwards.reference(details)
    assert not qq_forwards.reference(qq_context.metadata(details))
    details = qq_context.metadata({"parts":[*text, {"type":"text"}, {"type":"mention","qqId":"40004"}]})
    assert not qq_context.candidate(details, text="hey momo")
    assert not qq_context.candidate(qq_context.metadata(details), text="hey momo")


@pytest.mark.parametrize("number", [0, 1, 2])
def test_late_forward_cannot_silently_open_an_older_quoted_card(number, monkeypatch):
    parts = [{"type":"text", "text":"x"}] * 128
    parts += [{"type":"forward", "elementId":str(i+1)} for i in range(number)]
    details = qq_context.metadata({"parts": parts, "providerMessageId":"33", "replyMessageId":"22"})
    details = qq_context.metadata(details)
    old = {"providerMessageId":"22", "senderId":"50005", "parts":[{"type":"forward","elementId":"old"}]}
    monkeypatch.setattr(qq_forwards, "recent", lambda *args, **kw: [old])
    monkeypatch.setattr("app.services.mods.integration_version", lambda _: (1,1,18))
    calls = []
    def read(action, params):
        calls.append(params["messageId"])
        return {"result":{"messages":[]}}
    row = {"qq_metadata":json.dumps(details),"peer_id":"group:30003", "sender_id":"40004"}
    assert qq_forwards.current_page(row, read)["contentStatus"] == "unavailable"
    assert calls == {0:["22"], 1:["33"], 2:[]}[number]

@pytest.mark.parametrize("mode", ["expired", "empty", "missing"])
def test_provider_gets_an_explicit_failure_when_qq_cannot_open_the_record(monkeypatch, request, tmp_path, mode):
    monkeypatch.setenv("QQ_FIXTURE_MERGE", mode)
    core, trace = request.getfixturevalue("group")
    calls = []

    def provider(_cfg, messages, **kwargs):
        calls.append(json.loads(messages[-1]["content"]))
        yield {"type":"text","delta":"I cannot open the shared record."}

    monkeypatch.setattr(llm, "chat_stream", provider)
    event = record()
    if mode == "missing":
        event["elements"][-1]["arkElement"]["bytesData"] = json.dumps({"app":"com.tencent.multimsg"})
    sdk_incoming_record(tmp_path, event)
    process(core, "90301")
    entry, = calls
    assert entry["parts"][-1]["type"] == "forward"
    assert entry["forwarded"] == {"contentStatus":"unavailable", "handlingNotice":qq_forwards.UNAVAILABLE}
    assert "blue gate" not in str(entry)
    assert len(sdk_calls(trace,"getMultiMsg")) == (0 if mode == "missing" else 1)
    assert len(sdk_calls(trace,"sendMsg")) == 1


@pytest.mark.parametrize("shape", ["ark", "xml", "native"])
def test_private_and_group_use_their_own_records_with_identical_native_ids(group, tmp_path, monkeypatch, shape):
    core, trace = group
    seen = []

    def provider(_cfg, messages, **kwargs):
        seen.append(json.loads(messages[-1]["content"]))
        yield {"type":"text","delta":"Received."}

    monkeypatch.setattr(llm, "chat_stream", provider)
    shared = record()
    if shape == "xml":
        shared["elements"][-1] = {"elementType":13, "structLongMsgElement":{
            "xmlContent":'<msg serviceID="35" m_resid="fixture-hidden-resource"><title>Chat</title></msg>'}}
    elif shape == "native":
        shared["elements"][-1] = {"elementType":16, "multiForwardMsgElement":{"resId":"fixture-hidden-resource"}}
    private = {**shared, "chatType":1, "peerUid":"u_peer", "peerUin":"20002", "elements":shared["elements"][-1:]}
    sdk_incoming_record(tmp_path, [shared,private])
    deadline = time.monotonic() + 4
    while len(rows := db.query("SELECT * FROM inbox ORDER BY seq")) < 2:
        assert time.monotonic() < deadline
        time.sleep(.01)
    for row in rows:
        with core.run(row["run_id"], "qq", account_id=row["account_id"]) as admission:
            process_channel(core, row, ChannelAdmission(*admission))
    assert [m["source"]["conversationId"] for m in seen] == ["group:30003","20002"]
    assert "blue gate" in str(seen[0]) and "private note" not in str(seen[0])
    assert "private note" in str(seen[1]) and "blue gate" not in str(seen[1])
    assert len(sdk_calls(trace,"getMultiMsg")) == len(sdk_calls(trace,"sendMsg")) == 2
    assert "fixture-hidden" not in str(seen)
    for entry in seen:
        assert "内容暂无法读取" not in entry["body"]
        assert "contentStatus" not in entry["parts"][-1]


def test_three_pages_reach_the_model_in_order_without_skipping_a_row(monkeypatch, request, tmp_path):
    monkeypatch.setenv("QQ_FIXTURE_MERGE", "pages")
    core, trace = request.getfixturevalue("group")
    seen = []

    def provider(_cfg, messages, **kwargs):
        index = len(seen)
        entry = json.loads(next(m["content"] for m in messages if m["role"] == "user"))
        if index == 0:
            body = entry["forwarded"]
        else:
            body = result(messages, str(index))["result"]["messages"][0]["forwarded"]
        seen.extend(item["text"] for item in body["items"])
        if "nextOffset" in body:
            assert len(seen) == body["nextOffset"] and len(seen) < 35
            yield call("qq_read", str(len(seen)), operation="forward", peerId=entry["source"]["conversationId"],
                       messageId=entry["messageId"], forwardElementId=body["elementId"],
                       forwardOffset=body["nextOffset"], limit=12)
        else:
            yield {"type":"text","delta":"Page complete."}

    monkeypatch.setattr(llm,"chat_stream",provider)
    sdk_incoming_record(tmp_path, record())
    process(core,"90301")
    assert seen == ["Entry " + str(i) for i in range(35)]
    assert len(sdk_calls(trace,"getMultiMsg")) == 3


def test_nested_picture_enters_the_next_actual_request_as_pixels(group, tmp_path, monkeypatch):
    from test_vision import configured
    from test_qq_provider_matrix import decoded_image

    configured()
    core, trace = group
    seen = []

    def provider(_cfg, messages, tools, **kwargs):
        seen.append(messages)
        if len(seen) == 1:
            assert not any(isinstance(m["content"], list) for m in messages)
            bundle = json.loads(messages[-1]["content"])["forwarded"]
            image = bundle["items"][1]["parts"][0]
            assert image["type"] == "image"
            yield call("qq_read","picture",operation="attachment",peerId="group:30003",
                       messageId=bundle["messageId"],forwardElementId=bundle["elementId"],
                       forwardPath=image["forwardPath"],elementId=image["elementId"])
        else:
            reply = result(messages,"picture")
            assert "previewId" in reply["result"] and "dataBase64" not in str(reply)
            pixels = decoded_image([p for m in messages if isinstance(m["content"],list) for p in m["content"]
                                    if p["type"] == "image_url"])
            assert pixels.size == (12,8) and pixels.getpixel((6,4))[0] > 230
            yield {"type":"text","delta":"I can see the picture."}

    monkeypatch.setattr(llm,"chat_stream",provider)
    sdk_incoming_record(tmp_path, record())
    process(core,"90301")
    assert len(seen) == 2
    assert sdk_calls(trace, "downloadRichMedia") == [
        {"method":"downloadRichMedia","messageId":"90402","elementId":"70002"}]
    assert not db.query("SELECT 1 FROM inbox WHERE sender_id NOT IN ('20002')")


def test_long_first_quote_is_readable_and_can_be_continued_at_the_provider(monkeypatch, request, tmp_path):
    monkeypatch.setenv("QQ_FIXTURE_MERGE", "large")
    core, trace = request.getfixturevalue("group")
    calls = []

    def provider(_cfg, messages, **kwargs):
        calls.append(messages)
        if len(calls) == 1:
            entry = json.loads(messages[-1]["content"])
            page = entry["forwarded"]
            assert "A long note" in str(page["items"])
            assert page["items"][0]["truncated"] is True
            yield call("qq_read", "second", operation="forward", peerId="group:30003",
                       messageId=entry["messageId"], forwardElementId=page["elementId"],
                       forwardOffset=1, limit=1)
        else:
            assert "Meet at the blue gate" in str(result(messages, "second"))
            yield {"type":"text","delta":"I read the next part."}

    monkeypatch.setattr(llm,"chat_stream",provider)
    event = record()
    event["elements"].append({"elementType":1, "textElement":{"content":"Explain this. " + "合" * 2240}})
    sdk_incoming_record(tmp_path, event)
    process(core,"90301")
    assert len(calls) == 2
    assert len(sdk_calls(trace,"getMultiMsg")) == 2

@pytest.mark.parametrize("withdraw", ["none", "policy", "plugin"])
def test_owner_read_does_not_outlive_the_policy_seen_by_the_model(group, tmp_path, monkeypatch, withdraw):
    from app.services import mods, turn
    core, trace = group
    sdk_incoming_record(tmp_path, record(mentioned=False))
    row = wait_for_status("90301", "observed")
    ref = qq_forwards.reference(json.loads(row["qq_metadata"]))
    requests = []

    def provider(_cfg, messages, tools, **kwargs):
        requests.append(messages)
        if len(requests) == 1:
            yield call("qq_read", "open", operation="forward", peerId="group:30003", messageId="90301", forwardElementId=ref)
        else:
            assert "Meet at the blue gate" in str(result(messages, "open"))
            assert not any(t["function"]["name"] == "memory_add" for t in tools)
            yield {"type":"text","delta":"Read."}

    # Withdraw after the broker returned, just before Pi prepares the next step.
    run_call = turn.run_call
    receipts = []
    def withdraw_after_read(*args, **kwargs):
        reply = run_call(*args, **kwargs)
        receipts.append(reply)
        if withdraw == "policy":
            social.put("qq", {"groupAllowlist":[]})
        elif withdraw == "plugin":
            monkeypatch.setattr(mods, "integration_root", lambda _: None)
        return reply

    monkeypatch.setattr(llm, "chat_stream", provider)
    monkeypatch.setattr(turn, "run_call", withdraw_after_read)
    item = core.enqueue("meeting","fixture-local","ask-about-record","Look at the chat record")
    with core.run(item["run_id"],client="fixture-client",lease="fixture-lease"):
        token = turn.current_run.set(item["run_id"])
        try:
            events = list(turn.run_turn(item["text"], run_id=item["run_id"]))
        finally:
            turn.current_run.reset(token)
    assert len(receipts) == 1 and "Meet at the blue gate" in str(receipts[0])
    assert len(sdk_calls(trace,"getMultiMsg")) == 1
    assert len(requests) == (2 if withdraw == "none" else 1)
    assert not [e for e in events if e["t"]=="error"]
    assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE '%Meet at%'")

def test_oversized_quote_keeps_its_tail_on_authorized_pi_pages(monkeypatch, request, tmp_path):
    monkeypatch.setenv("QQ_FIXTURE_MERGE", "large")
    core, trace = request.getfixturevalue("group")
    chunks, calls = [], []

    def provider(_cfg, messages, tools, **kwargs):
        calls.append(len(messages))
        if len(calls) == 1:
            entry = json.loads(messages[-1]["content"])
            assert "end of note" not in str(entry) and entry["forwarded"]["nextOffset"] == 0
            yield call("qq_read", "first", operation="forward", peerId="group:30003",
                       messageId=entry["messageId"], forwardElementId=entry["forwarded"]["elementId"],
                       forwardOffset=0, limit=1)
            return
        page = result(messages, "first" if len(calls) == 2 else f"more-{len(calls)-1}")
        assert page["tool"] == "qq_read" and page.get("trust") == "external", page.keys()
        if "text" in page:
            chunks.append(page["text"])
            if "nextOffset" not in page:
                payload = json.loads("".join(chunks))
                assert payload["result"]["messages"][0]["forwarded"]["items"][0]["text"].endswith(" end of note")
                yield {"type":"text","delta":"Read to the end."}
                return
        pointer = result(messages, "first")
        assert any(t["function"]["name"] == "harness_result_read" for t in tools)
        yield call("harness_result_read", f"more-{len(calls)}",
                   entryId=pointer["entryId"], offset=page.get("nextOffset",0), limit=4000)

    monkeypatch.setattr(llm,"chat_stream",provider)
    event = record()
    event["elements"].append({"elementType":1, "textElement":{"content":"Explain. " + "合" * 2240}})
    sdk_incoming_record(tmp_path, event)
    process(core,"90301")
    assert len(calls) >= 3 and len(sdk_calls(trace, "getMultiMsg")) == 2
    assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE '%end of note%'")
    assert not db.query("""SELECT 1 FROM pi_harness_entries
        WHERE json_extract(body,'$.message.role')='assistant' AND body LIKE '%forwardElementId%'""")
