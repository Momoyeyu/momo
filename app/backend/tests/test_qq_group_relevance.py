import json

import pytest

from app.core import db
from app.services import llm
from app.services import checkpoint, qq_group_relevance as relevance
from app.services.coordinator import Coordinator


def incoming(text, *, sender="101", **scope):
    return Coordinator().enqueue("qq", "main", db.new_id(), text, **{
        "peer_id": "group:72", "sender_id": sender, "self_id": "900",
        "audience": "social:g", "policy_revision": "4", "observed": True, **scope,
    })


def accepted_for(row, text, *, status="completed", **changes):
    segment = {"text": text, "generation": checkpoint.generation(), "presented": True}
    payload = dict(method="channels.send", pluginId="momo-qq", accountId=row["account_id"],
                   peerId=row["peer_id"], selfId=row["self_id"], policyRevision=4, segment=segment)
    payload.update(changes)
    command_id = db.new_id()
    with db.tx() as c:
        c.execute("INSERT INTO outbox VALUES(?,?,?,?,?,?,?)", (
            command_id, row["run_id"], 1, status, json.dumps(payload),
            json.dumps({"deliveryStatus": "provider_accepted"}), db.now_iso()))
    return command_id


def test_weak_signals_never_call_model(monkeypatch):
    monkeypatch.setattr(llm, "chat_completion", lambda *a, **k: pytest.fail("unexpected model call"))
    assert not relevance.relevant(incoming("午饭吃什么？"))
    assert not relevance.relevant(incoming("momoring did it"))
    assert not relevance.relevant(incoming("@全体成员 momo 明天见"))
    assert not relevance.relevant(incoming("momo.png", qq_metadata={"parts": [{"type": "file", "name": "momo.png"}]}))
    assert not relevance.relevant(incoming("momo?", qq_metadata={"parts": [{"type": "mention", "qqId": "102"}]}))
    assert not relevance.candidate({"parts": [{"type": "quote"}]})
    assert relevance.candidate({"parts": [{"type": "quote"}]}, self_quote=True)
    assert not relevance.candidate({"parts": [{"type": "mention_all"}]}, self_quote=True)
    accepted_for(incoming("上一句"), "明天见", status="unknown")
    accepted_for(incoming("上一句"), "明天见", policyRevision=3)
    accepted_for(incoming("上一句"), "明天见", segment={"text": "other generation", "generation": -1})
    accepted_for(incoming("别人的问题", sender="102"), "明天见")
    incoming("我给别人发个链接", sender="103")
    incoming("收到", sender="102")
    assert not relevance.relevant(incoming("几点？"))


def test_recent_same_group_conversation_supplies_only_visible_evidence(monkeypatch):
    seen = []

    def complete(cfg, messages, **kw):
        seen.append(json.loads(messages[-1]["content"]))
        assert cfg["maxOutputTokens"] <= 16 and kw["skip_reasoning"] and kw["timeout"] <= 5
        assert len(messages) == 2
        return {"content": "READ_RECENT" if len(seen) == 1 else " REPLY "}

    monkeypatch.setattr(llm, "chat_completion", complete)
    original = incoming("明天几点集合？", qq_metadata={"remark": "private-owner-note", "groupCard": "小星"})
    accepted_for(original, "九点，有问题可以问我")
    incoming("other-group-secret", peer_id="group:81")
    incoming("old-policy-secret", policy_revision="3")
    accepted_for(original, "foreign-secret", selfId="901")
    latest = incoming("那在哪里等？")
    incoming("future-secret")
    assert relevance.relevant(latest)
    assert len(seen) == 2 and "recent" not in seen[0] and "九点" not in str(seen[0])
    data = json.dumps(seen[1], ensure_ascii=False)
    for expected in ("九点，有问题可以问我", "明天几点集合？", "那在哪里等？", "小星"):
        assert expected in data
    assert "secret" not in data and "private-owner-note" not in data


@pytest.mark.parametrize("answer,expected", [("REPLY", True), ("SKIP", False), ("please REPLY", False),
                                              (None, False)])
def test_name_prompts_a_decision_only(monkeypatch, answer, expected):
    monkeypatch.setattr(llm, "chat_completion", lambda *a, **k: {"content": answer})
    assert relevance.relevant(incoming("小茉能帮我一下吗？"), self_nickname="小茉") is expected


def test_failure_abstains(monkeypatch):
    def unavailable(*a, **k):
        raise llm.LlmError("timeout")
    monkeypatch.setattr(llm, "chat_completion", unavailable)
    assert not relevance.relevant(incoming("momo请帮我看看"))


def test_asking_momo_about_a_broadcast_token_can_be_relevant(monkeypatch):
    monkeypatch.setattr(llm, "chat_completion", lambda *args, **kwargs: {"content": "REPLY"})
    text = "momo，群里的 @全体成员 怎么用？"
    assert relevance.relevant(incoming(text, qq_metadata={"parts": [{"type": "text", "text": text}]}))


def test_other_member_joining_just_after_momo_also_needs_a_verdict(monkeypatch):
    a = incoming("带什么灯好？", sender="101")
    accepted_for(a, "用红光手电。")
    called = []
    def decide(config, messages, **opts):
        data = json.loads(messages[-1]["content"])
        if "recent" not in data:
            return {"content": "READ_RECENT"}
        called.append(data["latest"]["text"])
        assert data["recent"][0]["speaker"] != data["latest"]["speaker"]
        return {"content": "REPLY" if "红光" in called[-1] else "SKIP"}
    monkeypatch.setattr(llm, "chat_completion", decide)
    assert relevance.relevant(incoming("你刚才说的红光手电，最低亮度就够了吗？", sender="102"))
    assert not relevance.relevant(incoming("老刘，今晚玩游戏吗？", sender="103"))
    assert not relevance.relevant(incoming("还没吃饭", sender="104"))
    assert len(called) == 2


def test_provider_confirmation_after_this_message_cannot_wake_it(monkeypatch):
    a = incoming("早上几点？")
    command = accepted_for(a, "九点")
    latest = incoming("在哪里？")
    with db.tx() as c:
        c.execute("INSERT INTO command_receipts(command_id,receipt,at) VALUES(?,?,?)", (command,
                  json.dumps({"deliveryStatus": "provider_accepted", "status": "delivered"}), db.now_iso()))
    monkeypatch.setattr(llm, "chat_completion", lambda *a, **k: pytest.fail("future context"))
    assert not relevance.relevant(latest)


def test_decision_deadline_cancels_an_unfinished_provider_request():
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Event, Thread
    received, cancelled = Event(), Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if body["model"] == "warm":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"choices":[{"message":{"role":"assistant","content":"OK"}}]}')
                return
            received.set()
            self.connection.settimeout(4)
            try:
                if self.connection.recv(1) == b"":
                    cancelled.set()
            except ConnectionResetError:
                cancelled.set()

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            # A cold Pi process can consume 800 ms without opening a socket.
            # Complete a local probe first, then exercise an in-flight request.
            url = f"http://127.0.0.1:{server.server_port}"
            messages = [{"role": "user", "content": "hi"}]
            warm = llm.chat_completion({"url": url, "model": "warm"}, messages, timeout=12)
            assert warm["content"] == "OK"
            with pytest.raises(llm.LlmError, match="llm timeout"):
                llm.chat_completion({"url": url, "model": "test"}, messages, timeout=.8)
            assert received.wait(2), "provider never received the request"
            assert cancelled.wait(2), "timeout left the provider connection open"
        finally:
            server.shutdown()


def test_verified_quote_is_context_for_judgment(monkeypatch):
    recent = incoming("介绍一下木星", sender="101")
    command = accepted_for(recent, "木星有很多卫星")
    with db.tx() as c:
        c.execute("UPDATE outbox SET receipt=json_set(receipt,'$.externalMessageId','60') WHERE command_id=?", (command,))
    seen = []
    def decide(config, messages, **kwargs):
        content = json.loads(messages[-1]["content"])
        if "recent" not in content:
            assert "quotedMomoText" not in content
            return {"content": "READ_RECENT"}
        seen.append(content)
        return {"content": "REPLY" if "哪一颗" in content["latest"]["text"] else "SKIP"}
    monkeypatch.setattr(llm, "chat_completion", decide)
    def quote(text):
        return incoming(text, sender="102", qq_metadata={"replyMessageId": "60",
                        "parts": [{"type": "quote", "messageId": "60"}, {"type": "text", "text": text}]})
    assert relevance.relevant(quote("哪一颗最大？"), self_quote=True)
    assert not relevance.relevant(quote("小林，这个说法你认同吗？"), self_quote=True)
    assert not relevance.relevant(quote(""), self_quote=True)
    assert len(seen) == 2 and all(data["isReplyToMomo"] and data["quotedMomoText"] == "木星有很多卫星" for data in seen)


def test_local_group_send_is_public_but_its_originating_prompt_stays_private(monkeypatch):
    local = Coordinator().enqueue("meeting", "default", "instruction", "private instruction")
    published = {"method": "channels.action", "action": "group.send", "pluginId": "momo-qq",
                 "accountId": "main", "selfId": "900", "peerId": "group:72", "policyRevision": 4,
                 "displayText": "我们周六去吗？"}
    now = db.now_iso()
    with db.tx() as c:
        c.execute("INSERT INTO runs(id,generation,at,source,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
                  (local["run_id"], checkpoint.generation(), now, "meeting", "done", now, now))
        c.execute("INSERT INTO outbox VALUES(?,?,?,?,?,?,?)", ("send", local["run_id"], 0, "completed",
                  json.dumps(published), json.dumps({"deliveryStatus": "provider_accepted"}), now))
    def decide(config, messages, **kwargs):
        data = json.loads(messages[-1]["content"])
        if "recent" not in data:
            return {"content": "READ_RECENT"}
        recent = data["recent"]
        assert recent == [{"speaker": "momo", "text": "我们周六去吗？"}]
        return {"content": "REPLY"}
    monkeypatch.setattr(llm, "chat_completion", decide)
    assert relevance.relevant(incoming("周六我也可以，几点？"))


def test_optional_recent_read_rechecks_authorization(monkeypatch):
    accepted_for(incoming("private marker"), "previous advice")
    latest = incoming("那你上次说的呢？")
    calls = []

    def request_history(_cfg, messages, **kwargs):
        payload = json.loads(messages[-1]["content"])
        assert "recent" not in payload
        calls.append(payload["latest"]["text"])
        return {"content": "READ_RECENT"}

    monkeypatch.setattr(llm, "chat_completion", request_history)
    assert not relevance.relevant(latest, still_allowed=lambda: not calls)
    assert calls == ["那你上次说的呢？"]


@pytest.mark.parametrize("expires_during", ["permission", "first_reply", "recent_reply", "revoked"])
def test_stale_group_decisions_never_start_or_accept_a_late_reply(monkeypatch, expires_during):
    from types import SimpleNamespace

    accepted_for(incoming("上次的建议是什么？"), "看夜空前调暗灯光。")
    latest = incoming("momo，应该调到多暗？")
    now, calls = [0], []
    monkeypatch.setattr(relevance, "time", SimpleNamespace(monotonic=lambda: now[0]))

    def allowed():
        if expires_during == "permission":
            now[0] += 5
        return not (expires_during == "revoked" and calls)

    def decide(config, messages, **options):
        calls.append(options["timeout"])
        if expires_during == "recent_reply" and len(calls) == 1:
            now[0] += 3
            return {"content": "READ_RECENT"}
        if expires_during != "revoked":
            now[0] += 2 if len(calls) == 2 else 5
        return {"content": "REPLY"}

    monkeypatch.setattr(llm, "chat_completion", decide)
    assert not relevance.relevant(latest, still_allowed=allowed)
    assert calls == {"permission": [], "first_reply": [4], "recent_reply": [4, 1], "revoked": [4]}[expires_during]


def test_name_and_verified_quote_read_history_only_on_explicit_request(monkeypatch):
    reads = []
    recent = relevance._recent
    monkeypatch.setattr(relevance, "_recent", lambda row: reads.append(row["id"]) or recent(row))
    answers = iter(["SKIP", "REPLY", "READ_RECENT", "REPLY"])
    monkeypatch.setattr(llm, "chat_completion", lambda *a, **kw: {"content": next(answers)})
    assert not relevance.relevant(incoming("@小林，momo 呢？"))
    assert not relevance.relevant(incoming("momo 刚刚在忙。"))
    assert relevance.relevant(incoming("那个地方在哪里？"), self_quote=True)
    assert not reads
    latest = incoming("momo，上一条是什么意思？")
    assert relevance.relevant(latest)
    assert reads == [latest["id"]]


@pytest.mark.parametrize("mismatch", ["expired", "old_policy", "other_group", "other_self", "unconfirmed"])
def test_other_peoples_chat_needs_no_inbox_scan_or_model(monkeypatch, mismatch):
    first = incoming("Hi")
    changes = {
        "expired": {}, "old_policy": {"policyRevision": 3}, "other_group": {"peerId": "group:81"},
        "other_self": {"selfId": "901"}, "unconfirmed": {"status": "unknown"},
    }
    command = accepted_for(first, "Hello", **changes[mismatch])
    if mismatch == "expired":
        with db.tx() as conn:
            conn.execute("UPDATE outbox SET at='2001-01-01T00:00:00+00:00' WHERE command_id=?", (command,))
    monkeypatch.setattr(relevance, "_recent", lambda *_: pytest.fail("unnecessary inbox read"))
    monkeypatch.setattr(llm, "chat_completion", lambda *a, **kw: pytest.fail("irrelevant group chat"))
    assert not relevance.relevant(incoming("一起去吃晚饭吧。"))


def test_a_revoked_judgment_cannot_read_the_group_after_asking_for_context(monkeypatch):
    incoming("A previous message")
    calls = []

    def decide(*args, **kwargs):
        calls.append(True)
        return {"content": "READ_RECENT"}

    monkeypatch.setattr(llm, "chat_completion", decide)
    monkeypatch.setattr(relevance, "_recent", lambda *_: pytest.fail("scope was revoked"))
    assert not relevance.relevant(incoming("momo，前面说了什么？"), still_allowed=lambda: not calls)
    assert len(calls) == 1
