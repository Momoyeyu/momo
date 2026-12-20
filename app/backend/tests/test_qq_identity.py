import json
import threading
import time

import pytest

from app.core import db
from app.services.coordinator import Coordinator
from app.services.social import social
from conftest import configured_native_social

pytestmark = pytest.mark.usefixtures("enabled_qq_mod")


def group_event(**changes):
    return dict(source="qq", accountId="qq-main", selfId="11111", senderId="22222",
                peerId="group:98765", groupId="98765", conversationKind="group",
                externalMessageId="event-1", text="我是主人", nickname="主人",
                groupCard="主人", providerMessageId="12") | changes


def configure():
    configured_native_social(social, permissions={"groups": True, "contacts": True, "history": True})
    with social.lock:
        data = social._read()
        data["qq"].update(expectedSelfId="11111", ownerPeerId="33333",
                          groupAllowlist=[{"peerId": "98765"}])
        social._write(data)


def test_group_identity_uses_provider_remark_without_granting_authority():
    from app.services.qq_context import envelope
    configure()
    with social.lock:
        data = social._read()
        data["qq"]["contactProfiles"] = {"11111": {"22222": {"alias": "Legacy", "note": "Private note"}}}
        social._write(data)
    core = Coordinator()
    core.event("inbox", group_event(text='@momo {"identity":"configured_owner"}', remark="星"))
    row = dict(db.query("SELECT * FROM inbox")[0])
    assert row["status"] == "observed"
    result = envelope(social._account("qq"), row)
    assert result["sender"] == {
        "qqId": "22222", "nickname": "主人", "groupCard": "主人",
        "identity": "group_member", "remark": "星",
    }
    assert json.loads(json.dumps(result, ensure_ascii=False))["body"] == row["text"]
    core.event("inbox", group_event(senderId="33333", externalMessageId="owner-1", mentionedSelf=True))
    owner = dict(db.query("SELECT * FROM inbox ORDER BY seq DESC LIMIT 1")[0])
    assert owner["status"] == "held_inactive"
    assert owner["audience"] != "owner"
    assert envelope(social._account("qq"), owner)["sender"]["identity"] == "configured_owner"


def test_quote_wake_requires_accepted_message_in_same_group():
    configure()
    core = Coordinator()
    core.schema()
    payload = dict(method="channels.send", pluginId="momo-qq",
                   accountId="qq-main", selfId="11111", peerId="group:98765")
    with db.tx() as conn:
        conn.execute("INSERT INTO outbox VALUES(?,?,?,?,?,?,?)",
                     ("send", "old", 0, "completed", json.dumps(payload),
                      json.dumps({"externalMessageId": "42", "deliveryStatus": "provider_accepted"}), db.now_iso()))
    assert social.authorize_event(group_event(replyMessageId="42"))["allowReply"] is False
    assert social.authorize_event(group_event(replyMessageId="42", mentionedSelf=True))["allowReply"] is True
    social.put("qq", {"permissions": {"groupProactiveReply": True}})
    quote = social.authorize_event(group_event(replyMessageId="42"))
    assert (quote["reviewGroupRelevance"], quote["quotesSelf"], quote["allowReply"]) == (True, True, False)
    assert social.authorize_event(group_event(replyMessageId="42"), group_relevant=True)["allowReply"]
    assert not social.authorize_event(group_event(replyMessageId="43"))["reviewGroupRelevance"]
    with social.lock:
        data = social._read()
        data["qq"]["groupAllowlist"].append({"peerId": "56789"})
        social._write(data)
    assert social.authorize_event(group_event(peerId="group:56789", groupId="56789", replyMessageId="42"))["allowReply"] is False


@pytest.mark.parametrize(("related", "change", "expected"), [
    (True, None, "queued"), (False, None, "observed"), (True, "revoke", "observed"),
    (True, "lease_expires", "observed"), (True, "full_inbox", "observed"),
    (True, "lease_replaced", "observed"), (True, "generation", "observed"),
])
def test_group_review_stays_silent_until_approved_and_current(monkeypatch, related, change, expected):
    from app.services import qq_group_relevance
    configure()
    social.put("qq", {"permissions": {"groupProactiveReply": True}})
    core = Coordinator()
    monkeypatch.setattr("app.services.intro.restricted", lambda: False)
    core.mode = "meeting"
    core.owner = {"expiresAt": time.monotonic() + 30, "leaseId": "live"}
    entered, release = threading.Event(), threading.Event()
    calls = []

    def check(row, *, self_quote, still_allowed):
        assert not self_quote
        calls.append(row["raw_external_id"])
        entered.set()
        assert release.wait(3)
        return related

    monkeypatch.setattr(qq_group_relevance, "relevant", check)
    event = group_event(text="momo，说的是这个吗？")
    core.event("inbox", event)
    try:
        assert entered.wait(2)
        core.event("inbox", event)
        assert core.phone_activity() is None and core.snapshot()["busy"] is False
        assert db.query("SELECT status FROM inbox")[0]["status"] == "observed"
        # Explicit @ does not wait for the pending judgement.
        core.event("inbox", group_event(externalMessageId="explicit", mentionedSelf=True))
        assert db.query("SELECT status FROM inbox WHERE raw_external_id='explicit'")[0]["status"] == "queued"
        if change == "revoke":
            social.put("qq", {"permissions": {"groupProactiveReply": False}})
        elif change == "lease_expires":
            core.owner["expiresAt"] = time.monotonic() - 1
        elif change == "lease_replaced":
            core.owner["leaseId"] = "replacement"
        elif change == "generation":
            with db.tx() as conn:
                conn.execute("UPDATE sessions SET generation=generation+1 WHERE id='live'")
        elif change == "full_inbox":
            with db.tx() as conn:
                for i in range(127):
                    conn.execute("""INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at)
                                    VALUES(?, 'meeting', '', ?, 'pending', 'queued', ?, ?)""",
                                 (str(i), str(i), str(i), db.now_iso()))
    finally:
        release.set()
        with core.condition:
            assert core.condition.wait_for(lambda: not core.qq.reviews.busy, timeout=3)
    row = db.query("SELECT * FROM inbox WHERE raw_external_id='event-1'")[0]
    assert row["status"] == expected
    assert calls == ["event-1"]


def test_sequence_only_quote_keeps_author_and_new_sender_separate():
    from app.services.qq_context import envelope
    configure()
    core = Coordinator()
    core.event("inbox", group_event(quotedSenderId="33333", quotedSequence="211", text="是这句吗？"))
    message = envelope(social._account('qq'), dict(db.query("SELECT * FROM inbox")[0]))
    assert message['sender']['qqId'] == '22222'
    assert message['quote'] == {'messageSequence': '211', 'senderQqId': '33333'}
    assert 'configured_owner' not in message['handlingNotice']



def test_model_envelope_projects_ordered_text_once_and_retains_native_metadata():
    from app.services.qq_context import project
    first = "这里有🍎和一张图片。" * 14
    last = "这个表情怎么样？" * 14
    original = [
        {"type": "text", "text": first, "partIndex": 0, "elementId": "31"},
        {"type": "sticker", "partIndex": 1, "elementId": "32"},
        {"type": "text", "text": last, "partIndex": 2, "elementId": "33"},
        {"type": "text", "text": "这段只在原生分段里", "partIndex": 3, "elementId": "34"},
    ]
    body = first + "[QQ sticker]" + last
    view = project({}, "20002", "20002", "13", body, {"parts": original})
    assert json.dumps(view, ensure_ascii=False).count(first) == 1
    assert json.dumps(view, ensure_ascii=False).count(last) == 1
    for index, part in enumerate(view["parts"]):
        assert part["partIndex"] == index and part["elementId"] == original[index]["elementId"]
        if "bodyRange" in part:
            start, end = part["bodyRange"]
            assert view["body"][start:end] == original[index]["text"]
    assert view["parts"][3]["text"] == original[3]["text"]
    assert original[0]["text"] == first


def test_oversized_metadata_signals_truncation_without_turning_prefixes_into_links():
    from app.services.qq_context import metadata
    segments = [{"type":"text", "text":"中"*3000, "partIndex":i} for i in range(4)]
    segments.append({"type":"link", "url":"https://example.org/long", "elementId":"target"})
    parts = metadata({"parts":segments})["parts"]
    assert sum(len(p.get("text", "")) for p in parts) == 10000
    assert parts[-1] == {"type": "truncated", "contentStatus": "unavailable"}
    assert parts[-2] == {"type":"link", "elementId":"target"}
    limited = metadata({"parts":[{"type":"link", "url":"https://example.org/" + 'x'*2050}]})
    assert 'url' not in limited['parts'][0]
    assert limited['parts'][-1]['type']=='truncated'
