"""QQ continuity across an IM upgrade. Only the host and model are simulated."""

import json
from unittest.mock import Mock

import pytest
from fastapi.testclient import TestClient

from app.core import db
from app.core.plugin_host import HostError
from app.core.private_profile import store_directory
from app.main import app
from app.services import channel_processing, checkpoint, delivery_ledger, intro, qq_names, turn
from app.services.coordinator import ChannelAdmission, Coordinator

# Pre-ownerOnly releases derived the two non-owner audience keys without selfId.
# Keep the persisted identifiers independent of the current derivation.
FRIEND = "social:00b8b6c1ad738297436bdb5f90fa7c7864daab77b184495a03707ed7413750ac"
GROUP = "social:bcddd1c4190450be30d7695847052cbc8ebc52ee4d773fcbb1bbad38cedeb546"
EVENT = {
    "source": "qq", "pluginId": "momo-qq", "accountId": "qq-main", "selfId": "10001",
    "peerId": "20002", "senderId": "20002", "conversationKind": "private",
    "policyRevision": 7, "externalMessageId": "m1", "text": "明天见？", "remark": "小夏",
}


@pytest.fixture
def client(tmp_path, monkeypatch, enabled_qq_mod):
    # Write an old document directly. Going through today's settings writer
    # would hide a migration that accidentally widens or loses the allowlist.
    account = {
        "id": "momo-qq", "provider": "qq", "accountId": "qq-main", "transport": "managed",
        "expectedSelfId": "10001", "ownerPeerId": "20002", "enabled": True, "policyRevision": 7,
        "allowlistEnabled": True, "allowlist": [{"peerId": "20002"}, {"peerId": "30003"}],
        "groupAllowlist": [{"peerId": "40004"}], "permissions": {"groups": True},
        "token": "retired-fixture-secret", "credentialRef": "retired-fixture-ref",
    }
    path = store_directory(tmp_path, "social") / "accounts.json"
    path.parent.mkdir(mode=0o700, parents=True)
    path.write_text(json.dumps({"qq": account}), encoding="utf-8")
    path.chmod(0o600)
    monkeypatch.setattr(qq_names.cache, "resolve", lambda *_: ("小默", {}))
    monkeypatch.setattr(intro, "restricted", lambda: False)
    return TestClient(app)


def test_old_scopes_survive_settings_roundtrip_and_peer_local_redelivery(client):
    view = client.get("/api/social/accounts").json()
    account = next(row for row in view["accounts"] if row["provider"] == "qq")
    assert (account["id"], account["transport"], account["accountId"]) == ("momo-qq", "managed", "qq-main")
    assert (account["expectedSelfId"], account["ownerPeerId"]) == ("10001", "20002")
    assert account["selfNickname"] == "小默"
    assert account["allowlistEnabled"] and not account["ownerOnly"]
    assert [r["peerId"] for r in account["allowlist"]] == ["20002", "30003"]
    assert [r["peerId"] for r in account["groupAllowlist"]] == ["40004"]
    assert account["permissions"]["groups"] and not account["permissions"]["proactive"]
    assert "retired-fixture" not in json.dumps(view)
    saved = client.put("/api/social/accounts/qq", json={"allowlistEnabled": True})
    assert saved.status_code == 200 and saved.json()["policyRevision"] == 7

    core = Coordinator()
    # Freeze the old canonical key so two equally changed writers cannot mask a replay.
    core.schema()
    with db.tx() as conn:
        conn.execute("""
            INSERT INTO inbox(id, source, account_id, self_id, peer_id, sender_id, raw_external_id,
                              external_id, text, status, run_id, policy_revision, at)
            VALUES('prior','qq','qq-main','10001','20002','20002','m1',
                   '["10001","20002","m1"]',?,'completed','prior-run','7','2026-01-01')
        """, (EVENT["text"],))
    group = dict(EVENT, peerId="group:40004", groupId="40004", conversationKind="group", groupName="周末")
    for event in (
        EVENT, dict(EVENT, senderId="30003", peerId="30003"), dict(group, mentionedSelf=True),
        dict(group, externalMessageId="m2", text="@momo"),  # text alone isn't a native mention
        dict(EVENT, peerId="30003", externalMessageId="forged"),
        dict(EVENT, peerId="55555", senderId="55555"), dict(EVENT, policyRevision=6, externalMessageId="stale"),
        dict(group, groupId="66666", peerId="group:66666", mentionedSelf=True),
    ):
        core.event("inbox", event)
    db.reset()
    Coordinator().event("inbox", dict(EVENT, text="changed on retry"))
    rows = db.query("SELECT peer_id, raw_external_id, audience, status, text FROM inbox ORDER BY seq")
    assert [tuple(row) for row in rows] == [
        ("20002", "m1", "owner", "completed", EVENT["text"]),
        ("30003", "m1", FRIEND, "held_inactive", EVENT["text"]),
        ("group:40004", "m1", GROUP, "held_inactive", EVENT["text"]),
        ("group:40004", "m2", GROUP, "observed", "@momo"),
    ]


def test_partial_qq_reply_stays_unresolved_across_restart_without_replaying(client, monkeypatch):
    core = Coordinator()
    core.mode = "meeting"
    core.event("inbox", EVENT)
    row = dict(db.query("SELECT * FROM inbox")[0])
    rid = row["run_id"]
    parts = ["好呀！", "下午见。", "明天再聊。"]
    generation = checkpoint.generation()

    def model(content, *, run_id, source, audience, **_):
        assert (content.text, run_id, source, audience) == (EVENT["text"], rid, "qq", "owner")
        assert checkpoint.begin_turn(content.text, generation, row["at"], run_id=rid, source=source)
        for i, text in enumerate(parts):
            assert checkpoint.append_sentence(text, generation, row["at"], run_id=rid)
            yield {"t": "sentence", "text": text, "startsSegment": i > 0}
        checkpoint.finish_turn(generation, row["at"], run_id=rid)

    sent = []

    def request(method, params, **_):
        if method == "plugins.promptContext":
            return {"source": "qq", "pluginId": "momo-qq", "scope": "current_turn",
                    "sections": [{"id": "qq-chat", "content": "Reply to this conversation."}]}
        assert method == "channels.send"
        assert [params[k] for k in ("pluginId", "accountId", "selfId", "peerId", "policyRevision")] == [
            "momo-qq", "qq-main", "10001", "20002", 7,
        ]
        command = params["permit"]["commandId"]
        entry = delivery_ledger.find_command(command)
        assert entry["status"] == "pending"
        assert json.loads(entry["payload"])["segment"]["id"] == f"out:{rid}:{len(sent)}"
        sent.append(params["text"])
        if command == "second":
            raise HostError("lost receipt")
        return {"receipt": {"runId": rid, "commandId": command, "status": "completed",
                            "deliveryStatus": "provider_accepted", "externalMessageId": "a1"}}

    monkeypatch.setattr(turn, "run_turn", model)
    core.host = Mock(request=request)
    core.host.permit.side_effect = [
        {"commandId": key, "activityEpoch": core.epoch} for key in ("first", "second")
    ]
    channel_processing.process_channel(core, row, ChannelAdmission(core.epoch, generation))
    assert sent == parts[:2]
    db.reset()
    delivery_ledger.recover_after_restart()
    restored = Coordinator()
    restored.event("inbox", EVENT)
    assert [tuple(r) for r in db.query("SELECT run_id, status FROM inbox")] == [(rid, "unknown")]

    def phone():
        value = client.get("/api/phone", params={"app": "momo-qq", "peer": "20002"}).json()
        assert value["accountKey"] == "10001" and value["conversationName"] == "小夏"
        return [(item["direction"], item["text"]) for item in value["messages"]]

    records = client.get("/api/social/accounts/qq/records").json()["records"]
    assert {item["commandId"]: item["status"] for item in records} == {"first": "completed", "second": "unknown"}
    assert phone() == [("in", EVENT["text"]), ("out", parts[0])]
    late = {"commandId": "second", "runId": rid, "pluginId": "momo-qq", "accountId": "qq-main",
            "peerId": "20002", "status": "completed", "deliveryStatus": "provider_accepted",
            "externalMessageId": "a2"}
    restored.record_receipt(late)
    restored.record_receipt(late)
    assert phone() == [("in", EVENT["text"]), ("out", parts[0]), ("out", parts[1])]
    assert len(db.query("SELECT command_id FROM outbox")) == 2
