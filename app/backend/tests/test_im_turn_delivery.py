"""Real Pi loop, fake transport/model. All input, identities and keys are synthetic."""
from __future__ import annotations

import copy
import json
import time
import uuid

import pytest

from app.contracts.im import IMIncoming
from app.core import db
from app.core.plugin_host import HostError
from app.services import capability, channel_processing, checkpoint, delivery_ledger, im_identity, intro, llm, memory
from app.services.coordinator import ChannelAdmission, CoordinationError, runtime
from im_fixtures import (BOT, GROUP, MOCK, OWNER, RAW, SECRET, SELF, client, connect, grant, host, ok,
                         save, select)


class Transport:
    def __init__(self, host):
        self.host = host
        self.request = host.request
        self.sent = []
        self.replies = []
        self.outcome = lambda receipt: {"receipt": receipt}

    def __call__(self, method, params=None, timeout=None):
        if method != "channels.send":
            # The test host deliberately implements no QQ, MCP or virtual operations.
            return self.request(method, params, timeout=timeout)
        expected = {"pluginId", "accountId", "peerId", "selfId", "policyRevision", "route", "deliveryId", "text", "permit"}
        assert set(params) == expected
        permit = params["permit"]
        queued = delivery_ledger.find_command(permit["commandId"])
        assert queued["status"] == "pending"
        stored = json.loads(queued["payload"])
        assert stored["deliveryId"] == params["deliveryId"] == stored["segment"]["id"]
        assert stored["segment"]["text"] == params["text"]
        assert all(stored[k] == v for k, v in params["route"].items())
        self.sent.append(copy.deepcopy(params))
        receipt = {k: params[k] for k in ("accountId", "pluginId", "peerId", "deliveryId")}
        receipt.update({k: permit[k] for k in ("commandId", "runId", "activityEpoch")})
        receipt.update(channelId=params["route"]["channelId"], status="accepted",
                       externalMessageId="ack-" + str(len(self.sent)))
        self.replies.append(receipt)
        return self.outcome(receipt.copy())

    def incoming(self, *, group=False, **kwargs):
        body = MOCK["host"]["incoming" if group else "private"] | self.host.connects[-1]["binding"]
        body = body | {"senderId": "u1" if group else OWNER} | kwargs
        packet = body | {"inboxId": uuid.uuid4().hex}
        runtime.event("inbox", packet)
        with self.host.reported:
            assert self.host.reported.wait_for(
                lambda: any(a.get("inboxId") == packet["inboxId"] for a in self.host.acks), timeout=3)
        return self.host.acks[-1]["status"]

    def process(self, source=None):
        row = delivery_ledger.next_queued()
        assert row is not None
        with runtime.run(row["run_id"], source or row["source"], account_id=row["account_id"]) as admission:
            channel_processing.process_channel(runtime, row, ChannelAdmission(*admission))
        return delivery_ledger.incoming_for_run(row["run_id"])


@pytest.fixture
def transport(host, client, monkeypatch):
    transport = Transport(host)
    monkeypatch.setattr(host, "request", transport)
    def permit(run_id):
        return {"commandId": uuid.uuid4().hex, "activityEpoch": runtime.epoch, "runId": run_id}
    monkeypatch.setattr(host, "permit", permit, raising=False)
    monkeypatch.setattr(intro, "restricted", lambda: False)
    monkeypatch.setattr(runtime, "owner", {"clientId": "im", "leaseId": "synthetic", "expiresAt": time.monotonic() + 300})
    monkeypatch.setattr(runtime, "last_phone_activity", None)
    monkeypatch.setattr(runtime, "mode", "meeting")
    for name in ("focus", "phone_paused", "interrupt_hold"):
        monkeypatch.setattr(runtime, name, False)
    monkeypatch.setattr(runtime, "virtual_enabled", True)  # Deliberately available to catch accidental fallback.
    monkeypatch.setattr(llm, "chat_stream", lambda *_a, **_kw: iter([{"type": "text", "delta": "你好呀。"}]))
    transport.account = connect(client, grant(client, save(client), ownerPeerId=OWNER,
                                            permissions={"groups": True}, groupAllowlist=[GROUP]))
    return transport


def tool(name, **args):
    return {"type": "tool_calls", "calls": [{"type": "function", "id": "call-" + uuid.uuid4().hex,
            "function": {"name": name, "arguments": json.dumps(args, ensure_ascii=False)}}]}


def say(text):
    return {"type": "text", "delta": text}


@pytest.mark.parametrize("group", [False, True])
def test_text_im_runs_pi_and_replies_in_order_only_after_a_durable_receipt(transport, client, group, monkeypatch):
    requests = []
    def provider(cfg, messages, tools=None, **kwargs):
        requests.append(copy.deepcopy(messages))
        assert {v["function"]["name"] for v in tools} == capability.IM_TOOLS
        if len(requests) == 1:
            yield say("private tool plan")
            yield tool("common_time")
        elif len(requests) == 2:
            yield say("private follow-up")
            yield tool("memory_search", query="fixture")
        else:
            yield say("<ana")
            yield say("lysis>private step</analysis>第一条。")
            yield say("<momo-break/>第二条。")

    monkeypatch.setattr(llm, "chat_stream", provider)
    memory.add_memory("owner only", pinned=True)
    assert transport.incoming(group=group) == "committed"
    assert not requests and not transport.sent
    row = transport.process()
    assert row["status"] == "completed", row["failure_code"]
    assert len(requests) == 3 and all("owner only" not in str(request) for request in requests)
    recipient = im_identity.stored_event(row)
    assert recipient
    first_text = requests[0][-1]["content"]
    assert recipient.senderId in first_text and recipient.peerId in first_text and "external data" in first_text
    assert SECRET not in first_text and recipient.channelId not in first_text
    assert [send["text"] for send in transport.sent] == ["第一条。", "第二条。"]
    assert [s["deliveryId"] for s in transport.sent] == [f"out:{row['run_id']}:{index}" for index in (0, 1)]
    assert all(s["route"] == recipient.route() for s in transport.sent)
    assert (recipient.threadId == "th1") == group
    if not group:
        assert recipient.senderId == OWNER and recipient.peerId == "dm9"
    assert transport.incoming(group=group) == "duplicate"
    assert delivery_ledger.next_queued() is None
    history = checkpoint.history_page()["messages"]
    assert [m["text"] for m in history] == [recipient.text, "第一条。", "第二条。"]
    assert all(m["source"] == recipient.source and not m["externalMessageId"] for m in history)
    assert not any(checkpoint.replay_text(row["run_id"], m["eventId"]) for m in history)
    assert SELF not in str(history) and OWNER not in str(history)
    records = ok(client.get(BOT + "/records", params={"accountId": row["account_id"]}))["records"]
    assert [r["status"] for r in records] == ["accepted", "accepted"]
    phone = ok(client.get("/api/phone", params={
        "app": "im-" + row["account_id"], "peer": "chat_" + row["audience"][3:]}))
    assert [(m["text"], m["status"]) for m in phone["messages"]] == [
        (recipient.text, "received"), ("第一条。", "accepted"), ("第二条。", "accepted")]
    with checkpoint.audience_scope(row["audience"]):
        assert [r["text"] for r in checkpoint.context_rows()] == [recipient.text, "第一条。", "第二条。"]


@pytest.mark.parametrize("kind", ["audio", "video", "image", "sticker", "file", "unknown"])
def test_unsupported_payload_is_a_visible_event_not_a_model_prompt(transport, kind, monkeypatch, client):
    monkeypatch.setattr(llm, "chat_stream", lambda *_a, **_kw: pytest.fail("no generation for unsupported media"))
    assert transport.incoming(text="", contentType=kind) == "committed"
    assert transport.incoming(text="", contentType=kind) == "duplicate"
    assert not transport.sent and delivery_ledger.next_queued() is None
    row, = db.query("SELECT * FROM inbox")
    assert row["status"] == "unsupported"
    page = ok(client.get("/api/phone", params={
        "app": "im-" + row["account_id"], "peer": "chat_" + row["audience"][3:]}))
    assert page["messages"][0]["status"] == "unsupported"
    assert page["messages"][0]["contentType"] == kind
    assert not db.query("SELECT * FROM outbox")

def test_history_is_on_demand_same_topic_only_and_cannot_open_a_native_tool(transport, monkeypatch):
    for tag, thread in (("matching text", "th1"), ("other topic", "th2")):
        assert transport.incoming(group=True, text=tag, externalMessageId=tag, threadId=thread) == "committed"
        assert transport.process()["status"] == "completed"
    assert transport.incoming(text="private secret") == "committed"
    assert transport.process()["status"] == "completed"
    calls = []

    def provider(cfg, messages, tools, **kwargs):
        calls.append(copy.deepcopy(messages))
        if len(calls) == 1:
            yield tool("history_read")
        else:
            yield say("查到了。")

    monkeypatch.setattr(llm, "chat_stream", provider)
    assert transport.incoming(group=True, text="上一条是什么？", externalMessageId="lookup") == "committed"
    assert transport.process()["status"] == "completed"
    assert len(calls) == 2
    assert "matching text" not in str(calls[0])
    history = json.loads([m for m in calls[1] if m["role"] == "tool"][-1]["content"])
    assert [m["text"] for m in history["messages"]] == ["matching text", "你好呀。"]
    assert history["messages"][0]["sender"]["senderId"] == "u1"
    assert "private secret" not in str(calls) and "other topic" not in str(calls)
    assert all(secret not in str(calls) for secret in (SECRET, SELF, RAW))
    for name in ["qq_read", "qq_send", "screen_observe", "attention_control", "mod_settings_qq",
                 "image_read", "computer_request", "settings_change", "minecraft_action", "mcp_test"]:
        result = capability.run_call(tool(name)["calls"][0], origin="im")
        assert json.loads(result["content"])["code"] == "TOOL_UNAVAILABLE"


@pytest.mark.parametrize("mutation", [
    {"accountId": "other"}, {"peerId": "foreign"}, {"channelId": "other"}, {"senderId": "someone"},
    {"deliveryId": "other"}, {"commandId": "other"}, {"runId": "other"}, {"activityEpoch": 55},
    {"activityEpoch": False}, {"policyRevision": -1}, {"pluginId": "momo-qq"},
    {"status": "completed"}, {"status": "delivered"}, {"status": "accepted", "externalMessageId": None},
    {"status": "accepted", "externalMessageId": " "}, {"status": "accepted", "externalMessageId": 44},
    {"status": "unknown", "code": RAW}, {},
])
def test_unknown_or_unmatched_proof_never_presented_or_retried(transport, monkeypatch, client, mutation):
    monkeypatch.setattr(llm, "chat_stream", lambda *_a, **_kw: iter([say("一。<momo-break/>二。")]))
    def outcome(receipt):
        if not mutation:
            raise HostError("connection lost")
        return {"receipt": receipt | mutation | {"details": RAW}}
    transport.outcome = outcome
    assert transport.incoming() == "committed"
    row = transport.process()
    assert row["status"] == "unknown"
    assert len(transport.sent) == 1
    assert runtime.mode == "meeting"
    assert not runtime._unresolved_commands()
    assert not db.query("SELECT 1 FROM messages WHERE visible=1 AND role='assistant'")
    assert ok(client.get(BOT + "/records", params={"accountId": row["account_id"]}))["records"][0]["status"] == "unknown"
    # A replay cannot run a second turn, even if the same message comes back
    # on the same connection after a lost host RPC.
    db.reset()
    delivery_ledger.recover_after_restart()
    assert delivery_ledger.next_queued() is None
    record, = db.query("SELECT * FROM outbox")
    assert record["status"] == "unknown"
    assert RAW not in str(tuple(record))
    runtime.record_receipt(transport.replies[0])
    runtime.record_receipt(transport.replies[0])
    assert delivery_ledger.find_command(record["command_id"])["status"] == "accepted"
    assert len(db.query("SELECT * FROM command_receipts WHERE json_extract(receipt,'$.status')='accepted'")) == 1
    assert len(transport.sent) == 1
    assert transport.incoming() == "duplicate"


@pytest.mark.parametrize("status,code", [
    ("failed", "NOT_SENT"), ("unknown", "OUTCOME_UNKNOWN"),
    ("unsupported", "UNSUPPORTED"), ("cancelled", "CANCELLED"),
])
@pytest.mark.parametrize("supply_code", [True, False])
def test_provider_failure_is_minimal_and_classified(transport, client, status, code, supply_code):
    def outcome(receipt):
        receipt.pop("externalMessageId")
        receipt["status"] = status
        if supply_code:
            receipt["code"] = RAW
        receipt["body"] = RAW
        return receipt

    transport.outcome = outcome
    assert transport.incoming() == "committed"
    row = transport.process()
    assert row["status"] == status
    assert len(transport.sent) == 1
    item, = ok(client.get(BOT + "/records", params={"accountId": row["account_id"]}))["records"]
    assert (item["status"], item["code"]) == (status, code)
    assert RAW not in str([tuple(row) for row in db.query("SELECT * FROM command_receipts")])
    assert not db.query("SELECT * FROM messages WHERE visible=1 AND role='assistant'")


def test_unknown_is_local_to_one_account_and_requires_stopped_executor_to_close(transport, client, host):
    transport.outcome = lambda _: (_ for _ in ()).throw(HostError("timeout"))
    assert transport.incoming() == "committed"
    row = transport.process()
    command, = db.query("SELECT * FROM outbox")
    reconcile = dict(commandId=command["command_id"], outcome="closed_unknown")
    first = select(transport.account)
    assert client.post(BOT + "/reconcile", json=first | reconcile).status_code == 409
    from im_fixtures import FORM
    second = connect(client, grant(client, save(client, FORM | {"appId": "other-app"}), ownerPeerId=OWNER))
    assert client.post(BOT + "/reconcile", json=select(second) | reconcile).status_code == 409
    transport.outcome = lambda r: {"receipt": r}
    assert transport.incoming() == "committed"
    assert transport.process()["status"] == "completed"
    assert runtime.mode == "meeting"
    paused = ok(client.post(BOT + "/disconnect", json=first))
    assert paused["accountId"] == row["account_id"]
    assert client.post(BOT + "/connect", json=select(paused)).status_code == 409
    closed = ok(client.post(BOT + "/reconcile", json=select(paused) | reconcile))
    assert closed["records"][0]["status"] == "closed_unknown"
    fresh = connect(client, paused)
    assert fresh["status"] == "connected"
    assert transport.incoming() == "duplicate"
    assert len(transport.sent) == 2


def test_unknown_and_tampered_channels_have_no_virtual_fallback(transport, monkeypatch):
    assert transport.incoming() == "committed"
    original = dict(delivery_ledger.next_queued())
    monkeypatch.setattr(llm, "chat_stream", lambda *_a, **_kw: pytest.fail("denied inference"))
    monkeypatch.setattr(runtime, "command", lambda *_a, **_kw: pytest.fail("denied delivery"))
    for source in ("virtual", "unknown", "qq", "meeting"):
        channel_processing.process_channel(runtime, original | {"source": source}, ChannelAdmission(0, 0))
        assert delivery_ledger.incoming_for_run(original["run_id"])["status"] == "held_scope"
    assert not transport.sent

def test_revocation_before_inference_and_during_generation_cancels_without_fallback(transport, client, monkeypatch):
    def cancel(*args, **kwargs):
        yield say("provisional")
        ok(client.post(BOT + "/disconnect", json=select(transport.account)))
        yield say("never disclosed")

    monkeypatch.setattr(llm, "chat_stream", cancel)
    assert transport.incoming() == "committed"
    first = transport.process()
    assert first["status"] in {"interrupted", "held_scope"}
    assert not transport.sent
    assert not db.query("SELECT 1 FROM outbox")
    assert not db.query("SELECT 1 FROM messages WHERE role='assistant' AND visible=1")

@pytest.mark.parametrize("mutate", [
    {"contentType": "audio"}, {"contentType": "file"}, {"contentType": None}, {"contentType": {}},
    {"parts": [{"type": "audio"}]}, {"attachments": []}, {"file": "local"}, {"mediaId": "external"},
    {"arguments": {"action": "send"}}, {"recipient": "other"},
])
def test_non_text_or_unrecognized_fields_cannot_be_downgraded_to_a_text_send(transport, mutate):
    assert transport.incoming() == "committed"
    row = delivery_ledger.next_queued()
    event = im_identity.stored_event(row)
    with runtime.run(row["run_id"], row["source"], account_id=row["account_id"]) as (_, gen):
        delivery_id = f"out:{row['run_id']}:0"
        params = {k: event.route()[k] for k in ("pluginId", "peerId", "accountId", "selfId", "policyRevision")}
        params.update(route=event.route(), text="message", audience=row["audience"], deliveryId=delivery_id,
                      _segment={"id": delivery_id, "index": 0, "start": 0, "end": 7, "text": "message", "generation": gen})
        with pytest.raises(CoordinationError, match="UNSUPPORTED"):
            runtime.command("channels.send", params | mutate, row["run_id"])
        for method in ("channels.action", "virtual.deliver", "plugins.callTool", "channels.restore"):
            with pytest.raises(CoordinationError):
                runtime.command(method, params, row["run_id"])
    assert not transport.sent and not db.query("SELECT * FROM outbox")


def test_same_policy_resume_must_restore_the_original_route_before_inference(transport, client):
    assert transport.incoming(group=True) == "committed"
    old = delivery_ledger.next_queued()
    binding = transport.host.connects[0]["binding"]
    runtime.event("channel.status", binding | {"status": "paused"})
    assert not delivery_ledger.next_queued()
    runtime.event("channel.status", binding | {"status": "connected"})
    requests = []
    original = transport.request

    def request(method, params, **kwargs):
        if method == "channels.restore":
            requests.append(params)
            assert not db.query("SELECT * FROM runs")
            return {"restored": 1}
        return original(method, params, **kwargs)

    transport.request = request
    row = transport.process()
    assert row["status"] == "completed" and row["id"] == old["id"]
    assert len(requests) == len(transport.sent) == 1
    assert requests[0]["events"] == [im_identity.stored_event(old).model_dump(exclude_none=True)]
    assert transport.incoming(group=True) == "duplicate"


def test_uncertain_receipt_pauses_only_the_same_account_and_late_evidence_releases_pending(transport):
    transport.outcome = lambda _: {}
    assert transport.incoming() == "committed"
    first = transport.process()
    assert first["status"] == "unknown"
    assert transport.incoming(externalMessageId="next") == "committed"
    assert delivery_ledger.next_queued() is None
    assert db.query("SELECT status FROM inbox WHERE raw_external_id='next'")[0][0] == "held_unknown"
    runtime.record_receipt(transport.replies[0])
    transport.outcome = lambda receipt: receipt
    assert transport.process()["raw_external_id"] == "next"
    assert [sent["route"]["externalMessageId"] for sent in transport.sent] == [
        first["raw_external_id"], "next",
    ]


@pytest.mark.parametrize("notice", ["accepted", "failed", "cancelled", "unsupported"])
@pytest.mark.parametrize("timing", ["while_releasing", "after_release"])
def test_late_receipt_unblocks_an_already_waiting_turn_without_changing_its_route(
        transport, notice, timing, monkeypatch):
    transport.outcome = lambda _: {}
    assert transport.incoming() == "committed"
    assert transport.incoming(externalMessageId="waiting-before-A", group=True) == "committed"
    def settle():
        receipt = transport.replies[0].copy()
        if notice != "accepted":
            receipt.pop("externalMessageId")
            receipt["status"] = notice
        runtime.record_receipt(receipt)
        runtime.record_receipt(receipt)

    release = runtime.inbox_status
    def intercepted(identifier, status, **kwargs):
        if status == "unknown" and timing == "while_releasing":
            settle()
        return release(identifier, status, **kwargs)

    monkeypatch.setattr(runtime, "inbox_status", intercepted)
    first = transport.process()
    if timing == "after_release":
        assert db.query("SELECT status FROM inbox ORDER BY seq DESC LIMIT 1")[0][0] == "held_unknown"
        runtime._release_held()
        assert delivery_ledger.next_queued() is None
        settle()
    assert delivery_ledger.incoming_for_run(first["run_id"])["status"] == (
        "completed" if notice == "accepted" else notice)
    assert len(transport.sent) == 1
    transport.outcome = lambda r: r
    second = transport.process()
    assert second["raw_external_id"] == "waiting-before-A"
    assert second["status"] == "completed"
    assert [s["route"]["peerId"] for s in transport.sent] == ["dm9", "g1"]
    assert len(db.query("SELECT * FROM runs")) == 2


@pytest.mark.parametrize("mutation", ["sender", "tenant", "thread", "peer", "application", "account", "revision",
                                     "source", "suffix", "ordinal", "extra", "generation", "stale"])
def test_proof_is_checked_before_dispatch_not_after_a_write(transport, monkeypatch, mutation):
    assert transport.incoming(group=True) == "committed"
    original = runtime.command
    intercepted = []

    def tamper(method, params, *args, **kwargs):
        fake = copy.deepcopy(params)
        route = fake["route"]
        change = {
            "sender": "senderId", "tenant": "tenantId", "thread": "threadId", "peer": "peerId",
            "application": "appId", "account": "accountId", "source": "source", "revision": "policyRevision",
        }
        if mutation in change:
            route[change[mutation]] = "elsewhere"
        elif mutation == "ordinal":
            fake["_segment"]["index"] += 1
            fake["_segment"]["id"] = fake["deliveryId"] = params["deliveryId"].removesuffix("0") + "1"
        elif mutation == "suffix":
            fake["text"] = fake["_segment"]["text"] = "changed"
            fake["_segment"]["end"] = len(fake["text"])
        elif mutation == "generation":
            fake["_segment"]["generation"] += 1
        elif mutation == "extra":
            fake["_segment"]["start"] += 1
        elif mutation == "stale":
            runtime.event("channel.status", route | {"status": "connecting"})
            runtime.event("channel.status", route | {"status": "connected"})
        with pytest.raises(CoordinationError):
            original(method, fake, *args, **kwargs)
        assert not transport.sent and not db.query("SELECT * FROM outbox")
        intercepted.append(True)
        if mutation == "stale":
            raise CoordinationError("Interrupted")
        return original(method, params, *args, **kwargs)

    monkeypatch.setattr(runtime, "command", tamper)
    if mutation == "stale":
        with pytest.raises(CoordinationError, match="Interrupted"):
            transport.process()
        assert not transport.sent
    else:
        assert transport.process()["status"] == "completed"
        assert [s["text"] for s in transport.sent] == ["你好呀。"]
    assert intercepted == [True]


def test_platform_acceptance_is_not_remote_visibility(transport):
    assert transport.incoming() == "committed"
    row = transport.process()
    assert row["status"] == "completed"
    status = db.query("SELECT status FROM runs WHERE id=?", (row["run_id"],))[0][0]
    assert status == "accepted"
    assert [(r["role"], r["status"]) for r in db.query(
        "SELECT * FROM messages WHERE run_id=? ORDER BY seq", (row["run_id"],))] == [
            ("user", "received"), ("assistant", "accepted")]


@pytest.mark.parametrize("signal", ["paused", "identity_mismatch", "connecting"])
def test_late_delivery_never_reactivates_an_invalidated_transport(transport, client, signal):
    from im_fixtures import by_id, channel
    transport.outcome = lambda _: {}
    assert transport.incoming() == "committed"
    assert transport.incoming(group=True, externalMessageId="waiting") == "committed"
    assert transport.process()["status"] == "unknown"
    slot = transport.account["accountId"]
    assert by_id(client)[slot]["code"] == "OUTCOME_UNKNOWN"
    frame = channel(transport.host.connects[-1])
    runtime.event("channel.status", frame | {"status": signal})
    runtime.record_receipt(transport.replies[0])
    assert by_id(client)[slot]["status"] == signal
    assert not delivery_ledger.next_queued()
    runtime.event("channel.status", frame | {"status": "connected"})
    if signal == "identity_mismatch":
        assert not delivery_ledger.next_queued()
    else:
        transport.outcome = lambda r: r
        assert transport.process()["status"] == "completed"


@pytest.mark.parametrize("field", ["pluginId", "appId", "selfId", "tenantId", "source"])
def test_foreign_unresolved_operation_cannot_suspend_or_be_closed_by_current_slot(transport, client, field):
    row = transport.account
    event = transport.host.connects[0]["binding"] | {"method": "channels.send", "deliveryId": "foreign-op"}
    event[field] = "other"
    with db.tx() as conn:
        conn.execute("INSERT INTO outbox VALUES(?,?,?, 'unknown', ?,NULL,?)",
                     ("foreign-op", "foreign-run", 0, json.dumps(event), db.now_iso()))
    assert not ok(client.get(BOT + "/records", params={"accountId": row["accountId"]}))["records"]
    assert transport.incoming() == "committed"
    assert transport.process()["status"] == "completed"
    stopped = ok(client.post(BOT + "/disconnect", json=select(row)))
    attempt = select(stopped) | {"commandId": "foreign-op", "outcome": "closed_unknown"}
    assert client.post(BOT + "/reconcile", json=attempt).status_code == 409
    assert connect(client, stopped)["status"] == "connected"
    assert delivery_ledger.find_command("foreign-op")["status"] == "unknown"
