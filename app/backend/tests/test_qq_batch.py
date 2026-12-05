import json

from app.services.qq_batch import QQBatch


def call(name, args, id="command"):
    return {"id": id, "function": {"name": name, "arguments": json.dumps(args)}}


def test_sticker_data_dependency_is_decided_after_preview():
    send = call("qq_send", {"peerId":"42", "parts":[{"type":"sticker","stickerId":"a"}]})
    read = call("qq_read", {"operation":"sticker_preview","stickerId":"a"})
    batch = QQBatch([send, read])
    assert json.loads(batch.blocked(send)["content"])["code"] == "QQ_PREVIEW_PENDING"
    assert batch.blocked(read) is None
    assert QQBatch([send]).blocked(send) is None


def test_only_confirmed_send_releases_later_write_in_this_conversation():
    first = call("qq_send", {"peerId":"42","parts":[{"type":"text","text":"first"}]})
    next_send = call("qq_send", {"peerId":"42","parts":[{"type":"text","text":"next"}]}, "next")
    other = call("qq_send", {"peerId":"43","parts":[{"type":"text","text":"other"}]})
    batch = QQBatch([first, next_send, other])
    good = {"role":"tool","tool_call_id":"command","content":json.dumps({"receipt":{
        "status":"completed","deliveryStatus":"provider_accepted","externalMessageId":"123"}})}
    assert batch.observe(first,good) is good
    assert batch.blocked(next_send) is None
    missing = batch.observe(first, {"content":json.dumps({"receipt":{"status":"unknown"}})})
    assert json.loads(missing["content"])["ok"] is False
    assert json.loads(batch.blocked(next_send)["content"])["code"] == "QQ_SEND_NOT_DISPATCHED"
    assert batch.blocked(other) is None
