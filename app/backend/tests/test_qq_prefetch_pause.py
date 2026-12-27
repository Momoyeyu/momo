"""Interrupt a real QQ channel turn with only the transport and inference replaced."""
import time
import uuid
from unittest.mock import Mock

import pytest

from app.core import db
from app.core.plugin_host import HostError
from app.services import channel_processing, checkpoint, delivery_ledger
from app.services.coordinator import ChannelAdmission, Coordinator
from app.services.social import social
from conftest import configured_native_social


@pytest.fixture
def session(enabled_qq_mod):
    configured_native_social(social, permissions={"groups": True}, groupAllowlist=[{"peerId": "30003"}])
    core = Coordinator()
    core.started, core.mode = True, "meeting"
    core.owner = {"clientId": "client", "leaseId": "lease", "expiresAt": time.monotonic() + 60}
    core.host = Mock()
    core.host.permit.side_effect = lambda run: dict(commandId=uuid.uuid4().hex, activityEpoch=core.epoch, runId=run)
    account = social._account("qq")
    core.enqueue("qq", account["accountId"], "outer", "Shared record", self_id="10001", peer_id="group:30003",
                 sender_id="20002", audience=social._audience(account, "group:30003"),
                 policy_revision=account["policyRevision"],
                 qq_metadata={"mentionedSelf": True, "providerMessageId": "90301",
                              "parts": [{"type": "forward", "elementId": "card"}]})
    return core


def process_next(core):
    row = delivery_ledger.next_queued()
    assert row is not None
    with core.run(row["run_id"], "qq", account_id=row["account_id"]) as admission:
        channel_processing.process_channel(core, row, ChannelAdmission(*admission))


@pytest.mark.parametrize("pause_at", ["fetch", "fetch_stopped", "fetch_rejected", "model", "fetch_then_revoke"])
def test_paused_forward_refetches_under_current_scope_and_replies_once(session, monkeypatch, pause_at):
    core = session
    reads, prompts, sends = [], [], []

    def host(method, packet, timeout):
        if method == "plugins.promptContext":
            return dict(pluginId="momo-qq", source="qq", scope="current_turn",
                        sections=[dict(id="qq-group", content="Reply to this QQ group.")])
        receipt = dict(packet["permit"], status="completed")
        if method == "channels.send":
            sends.append(packet["text"])
            return {"receipt": dict(receipt, deliveryStatus="provider_accepted", externalMessageId="99001")}
        assert method == "channels.action" and packet["action"] == "history.list"
        assert packet["arguments"]["forwardElementId"] == "card"
        reads.append(packet["permit"]["runId"])
        if len(reads) == 1 and pause_at != "model":
            core.phone_paused = True
            core.epoch += 1
            core._cancel_generation()
            if pause_at == "fetch_rejected":
                raise HostError("PAUSED")
            if pause_at == "fetch_stopped":
                return {"receipt": dict(receipt, status="stopped")}
        bundle = dict(elementId="card", items=[dict(name="Alex", text=f"Read {len(reads)}")])
        return {"receipt": receipt, "result": {"messages": [
            dict(messageId="90301", senderId="20002", text="Shared record", forwarded=bundle)]}}

    def model(content, *, run_id, audience, expected_generation, retry_of, external_message_id, **_):
        prompts.append(content.forwarded["items"][0]["text"])
        at = db.now_iso()
        with checkpoint.audience_scope(audience):
            assert checkpoint.begin_turn(content.text, expected_generation, at, source="qq", run_id=run_id,
                                         external_message_id=external_message_id, retry_of=retry_of)
            if len(reads) == 1:
                core.focus = True
                core.epoch += 1
                core._cancel_generation()
                checkpoint.finish_turn(expected_generation, at, "interrupted", run_id=run_id)
                return
            checkpoint.append_sentence("Received.", expected_generation, at, run_id=run_id)
            checkpoint.finish_turn(expected_generation, at, run_id=run_id)
            yield {"t": "sentence", "text": "Received."}

    core.host.request.side_effect = host
    monkeypatch.setattr(channel_processing.turn, "run_turn", model)
    process_next(core)
    paused, = db.query("SELECT * FROM inbox")
    assert paused["status"] == ("held_focus" if pause_at == "model" else "held_paused")
    assert paused["retry_of"] == (reads[0] if pause_at == "model" else "")
    assert not sends and not delivery_ledger.next_queued()
    if pause_at == "fetch_then_revoke":
        social.put("qq", {"groupAllowlist": []})
    core.control("client", "lease", "resume", "focus_off" if pause_at == "model" else "resume_phone")
    process_next(core)
    if pause_at == "fetch_then_revoke":
        assert db.query("SELECT status FROM inbox")[0]["status"] == "held_scope"
        assert len(reads) == 1 and not prompts and not sends
        return
    assert len(reads) == 2 and sends == ["Received."]
    assert prompts == (["Read 1", "Read 2"] if pause_at == "model" else ["Read 2"])
    assert [r["text"] for r in db.query("SELECT text FROM messages WHERE visible=1 ORDER BY seq")] == [
        "Shared record", "Received."]
    assert db.query("SELECT status FROM inbox")[0]["status"] == "completed"


@pytest.mark.parametrize("method, action, status", [
    ("channels.send", None, "delivered"),
    ("channels.send", None, "unknown"),
    ("channels.send", None, "pending"),
    ("channels.action", "group.send", "completed"),
    ("channels.action", "message.send", "unknown"),
    ("channels.action", "stickers.collect", "completed"),
    ("channels.action", "media.incoming", "completed"),
    ("channels.action", "history.list", "completed"),  # Same lookup, now initiated by a tool.
    ("plugins.callTool", None, "completed"),
])
def test_prefetch_cannot_hide_another_command_from_the_retry_guard(session, method, action, status):
    row = delivery_ledger.next_queued()
    rid = row["run_id"]
    lookup = dict(pluginId="momo-qq", action="history.list", replyMode=True,
                  authorizationArguments={"forwardElementId": "card", "messageId": "90301"})
    delivery_ledger.register_command(rid, "read", 0, "channels.action", lookup)
    delivery_ledger.apply_receipt({"commandId": "read", "status": "completed"})
    with checkpoint.audience_scope(row["audience"]):
        assert checkpoint.begin_turn(row["text"], checkpoint.generation(), db.now_iso(), run_id=rid, source="qq")
    params = dict(lookup, action=action) if action else {}
    if action == "message.send":
        params["authorizationArguments"] = {"parts": [{"type": "text", "text": "Already sent."}]}
    delivery_ledger.register_command(rid, "other", 0, method, params)
    if status != "pending":
        delivery_ledger.apply_receipt({"commandId": "other", "status": status})
    session.inbox_status(row["id"], "processing")
    session.phone_paused = True
    assert not session.hold_unstarted_reply(row)
    assert delivery_ledger.incoming_for_run(rid)["status"] == "processing"


def test_a_missing_or_unsettled_prefetch_does_not_enable_replay(session):
    row = delivery_ledger.next_queued()
    session.phone_paused = True
    assert not session.hold_unstarted_reply(row, require_prefetch=True)
    delivery_ledger.register_command(row["run_id"], "read", 0, "channels.action", {
        "pluginId": "momo-qq", "action": "history.list", "replyMode": True,
        "authorizationArguments": {"forwardElementId": "card", "messageId": "90301"},
    })
    assert not session.hold_unstarted_reply(row)
    delivery_ledger.apply_receipt({"commandId": "read", "status": "unknown"})
    assert not session.hold_unstarted_reply(row)
