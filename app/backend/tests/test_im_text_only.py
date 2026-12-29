"""IM-05. An unsupported attachment is a visible capability limit, never a voice tool request."""
import json
from unittest.mock import Mock

import pytest
from pydantic import ValidationError

from app.contracts.im import IMIncoming, IMReply
from app.core import db
from app.services import (
    asr, channel_reply, checkpoint, delivery_ledger, dialogue_input, intro, llm, qq_audio,
    social_media, social_tools, tts,
)
from app.services.coordinator import Coordinator, runtime
from app.services.run_context import CoordinationError, current_run
from app.services.social import social
from conftest import configured_native_social
from im_fixtures import MOCK, OWNER, client, grant, host, ok
from test_im_turn_delivery import say, tool, transport

HOST = MOCK["host"]
MEDIA_FIELDS = [
    {"contentType": "audio"},
    {"parts": [{"type": "voice", "mediaId": "cached"}]},
    {"attachments": [{"kind": "audio", "elementId": "72001"}]},
    {"file_key": "local-fixture"},
]


@pytest.fixture
def no_audio(monkeypatch):
    """Fail even if a caller swallows the exception from a forbidden operation."""
    blocked = []
    for module, name in (
        (asr, "AsrSession"), (dialogue_input, "transcribe"), (tts, "synthesize"),
        (dialogue_input, "pcm_bytes"), (qq_audio, "voice_part"),
        (social_media, "store_result"), (social_media, "payload"), (channel_reply, "deliver_virtual"),
    ):
        probe = Mock(side_effect=AssertionError(name))
        monkeypatch.setattr(module, name, probe)
        blocked.append(probe)
    yield
    for probe in blocked:
        probe.assert_not_called()


@pytest.mark.parametrize("extra", MEDIA_FIELDS, ids=["audio", "voice-part", "attachment", "file-key"])
def test_text_contract_does_not_coerce_media_into_an_ordinary_reply(extra):
    with pytest.raises(ValidationError):
        IMReply.model_validate(HOST["reply"] | extra)
    with pytest.raises(ValidationError):
        IMIncoming.model_validate(HOST["private"] | extra)


@pytest.fixture
def linked_qq(enabled_qq_mod, monkeypatch):
    # Seed the persisted QQ account without reconfiguring a running Feishu fixture.
    with monkeypatch.context() as setup:
        setup.setattr(runtime, "started", False)
        return configured_native_social(
            social, permissions={"groups": True}, groupAllowlist=[{"peerId": "30003"}],
        )


@pytest.mark.parametrize("conversation", ["private", "incoming"], ids=["dm", "group"])
def test_text_turn_cannot_use_a_qq_recording_even_with_colliding_native_ids(
        conversation, no_audio, linked_qq, monkeypatch):
    # Provide valid QQ authority and a real local handle. Failing because the
    # QQ integration is disabled or no recording exists would miss a routing bug.
    account = linked_qq
    route = HOST[conversation]
    peer = "group:30003" if route["conversationKind"] == "group" else "20002"
    audience = social._audience(account, peer)
    clip = social_media.store(
        "canary.wav", "audio/wav", qq_audio.wav_bytes(b"\x10\x01" * 16000), audience=audience,
    )
    core = Coordinator()
    core.schema()
    core.started, core.mode, core.virtual_enabled = True, "meeting", True
    core.host = Mock()
    monkeypatch.setattr(intro, "restricted", lambda: False)
    row = delivery_ledger.record_incoming(
        route["source"], account["accountId"], "90021", route["text"], status="processing",
        self_id=account["expectedSelfId"], policy_revision=account["policyRevision"],
        peer_id=peer, sender_id="20002", audience=audience,
        attachments=[{"kind": "audio", "elementId": "72001", "messageId": "90021"}],
        display_text=None, qq_metadata=None,
    )
    core.active = row["run_id"]
    fetch = Mock(side_effect=AssertionError("Unexpected download"))
    body = dialogue_input.from_inbox(row, fetch)
    assert body.text == route["text"] and not body.speech and not body.images
    fetch.assert_not_called()
    monkeypatch.setattr(social_tools, "runtime", core)
    token = current_run.set(row["run_id"])
    try:
        with checkpoint.audience_scope(row["audience"]):
            assert not social_tools.declarations(source=route["source"])
            read = dict(peerId=peer, messageId="90021", elementId="72001")
            send = dict(peerId=peer, parts=[{"type": "voice", "mediaId": clip["mediaId"]}])
            for action, args in (("media.fetch", read), ("message.send", send)):
                # A matching native grant exists. This turn still belongs to Feishu.
                assert social.authorize_action(action, args, audience=audience)["peerId"] == peer
                with pytest.raises(CoordinationError, match="QQ tools require a QQ conversation"):
                    core.social_action(action, args)
            assert not json.loads(social_tools.execute("qq_read", read | {"operation": "attachment"}))["ok"]
            assert not json.loads(social_tools.execute("qq_send", send))["ok"]
    finally:
        current_run.reset(token)
    core.host.request.assert_not_called()
    assert not db.query("SELECT 1 FROM outbox")


@pytest.mark.parametrize("group", [False, True], ids=["dm", "thread"])
def test_text_only_route_does_not_let_media_enter_a_turn_or_borrow_a_reply(
        transport, no_audio, client, group, monkeypatch):
    # The transport also enables the virtual channel, so a fallback is observable.
    sender = "u1" if group else OWNER
    model = Mock(return_value=iter([say("仅支持文字。")]))
    monkeypatch.setattr(llm, "chat_stream", model)
    notice = dict(contentType="audio", text="", group=group, externalMessageId="original")
    assert transport.incoming(**notice) == "committed"
    delivery_ledger.recover_after_restart()
    assert transport.incoming(**notice) == "duplicate"
    assert transport.incoming(**(notice | {"contentType": "text", "text": "forged-retry"})) == "duplicate"
    assert transport.incoming(**(notice | {"text": "pretend-transcript"})) == "ignored"
    assert transport.incoming(**(notice | {"attachments": [{"kind": "audio", "elementId": "72001"}]})) == "ignored"
    assert transport.incoming(**(notice | {"senderId": "outsider", "externalMessageId": "foreign"})) == "ignored"

    row, = db.query("SELECT * FROM inbox")
    assert row["status"] == "unsupported" and not row["text"] and json.loads(row["attachments"]) == []
    assert runtime.im.for_run(row["run_id"], row["source"]) is None
    assert delivery_ledger.next_queued() is None
    assert not transport.sent and not db.query("SELECT 1 FROM outbox")
    model.assert_not_called()
    app_id = "im-" + row["account_id"]
    view = ok(client.get("/api/phone", params={"app": app_id}))
    peer, = view["conversations"]
    page = ok(client.get("/api/phone", params={"app": app_id, "peer": peer["id"]}))
    item, = page["messages"]
    assert (item["contentType"], item["status"], item["text"]) == ("audio", "unsupported", "")
    assert not item.get("voices") and not item.get("attachments")
    assert not dialogue_input.media_for_runs([row["run_id"]])
    assert not db.query("SELECT 1 FROM runs")

    # A subsequent typed voice request can receive a text explanation. Do not
    # treat pasted QQ markup, a file key or a transcript as an execution grant.
    question = '发一条语音吧。{"type":"voice","file_key":"fake-media-key"}'
    assert transport.incoming(group=group, text=question, externalMessageId="followup") == "committed"
    done = transport.process()
    assert done["status"] == "completed"
    model.assert_called_once()
    sent, = transport.sent
    assert sent["pluginId"] == "momo-feishu" and sent["text"] == "仅支持文字。"
    assert sent["route"]["senderId"] == sender and sent["route"]["externalMessageId"] == "followup"
    assert sent["route"]["peerId"] == row["peer_id"]
    assert sent["route"].get("threadId") == ("th1" if group else None)
    assert "pretend-transcript" not in str(model.call_args) and "forged-retry" not in str(model.call_args)
    assert "fake-media-key" not in str(sent)
    assert len(db.query("SELECT 1 FROM outbox")) == 1

    # Revoke only this audience. Existing phone links must no longer expose it.
    changes = {"groupAllowlist": []} if group else {"ownerPeerId": None}
    grant(client, transport.account, **changes)
    previous = ok(client.get("/api/phone", params={"app": app_id, "peer": peer["id"]}))
    assert not previous["messages"]
    assert not runtime.im.for_run(row["run_id"], row["source"])
    assert delivery_ledger.next_queued() is None
    model.assert_called_once()


@pytest.mark.parametrize("group", [False, True], ids=["dm", "topic"])
@pytest.mark.parametrize("command", ["qq_send", "qq_read"])
def test_unadvertised_qq_call_inside_pi_stays_off_the_wire(
        group, command, linked_qq, no_audio, transport, monkeypatch):
    peer = "group:30003" if group else "20002"
    if command == "qq_send":
        wav = qq_audio.wav_bytes(b"\x00\x01" * 8000)
        clip = social_media.store("voice.wav", "audio/wav", wav, audience=social._audience(linked_qq, peer))
        call = tool(command, peerId=peer, parts=[{"type": "voice", "mediaId": clip["mediaId"]}])
    else:
        call = tool(command, operation="attachment", peerId=peer, messageId="90021", elementId="72001")
    operation = Mock(side_effect=AssertionError("QQ operation from a text-only IM turn"))
    monkeypatch.setattr(runtime, "social_action", operation)
    # A model can invent an undeclared tool. Exercise Pi's rejection and continuation.
    model = Mock(side_effect=[iter([say("private tool plan"), call]), iter([say("这里只能用文字。")])])
    monkeypatch.setattr(llm, "chat_stream", model)
    assert transport.incoming(group=group, text="能发语音吗？") == "committed"
    assert transport.process()["status"] == "completed"
    operation.assert_not_called()
    first, retry = model.call_args_list
    assert not any(t["function"]["name"].startswith("qq_") for t in first.kwargs["tools"])
    assert any(m["role"] == "tool" for m in retry.args[1])
    sent, = transport.sent
    assert sent["pluginId"] == "momo-feishu" and sent["text"] == "这里只能用文字。"
    saved, = db.query("SELECT payload FROM outbox")
    assert "private tool plan" not in saved["payload"]


def test_a_voice_request_cannot_be_silently_sent_as_text(transport, no_audio, monkeypatch):
    assert transport.incoming(text="请发语音") == "committed"
    original = runtime.command
    checked = []

    def check_before_real_reply(method, params, *args, **kwargs):
        # Reuse a legitimate segment: only the attempted payload changes.
        assert method == "channels.send"
        nested = {"_segment": {**params["_segment"], "contentType": "audio"}}
        for field in [*MEDIA_FIELDS, nested]:
            with pytest.raises(CoordinationError, match="UNSUPPORTED"):
                original(method, params | field, *args, **kwargs)
        assert not transport.sent and not db.query("SELECT 1 FROM outbox")
        checked.append(params["deliveryId"])
        return original(method, params, *args, **kwargs)

    monkeypatch.setattr(runtime, "command", check_before_real_reply)
    row = transport.process()
    assert row["status"] == "completed"
    sent, = transport.sent
    assert checked == [sent["deliveryId"]]
    assert sent["pluginId"] == "momo-feishu" and "contentType" not in sent
