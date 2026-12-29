"""Executable desktop side of the IM v1 exchange. No host, network or credentials."""
import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from app.contracts import im


fixture = json.loads((Path(__file__).resolve().parents[2] / "contracts/im.mock.json").read_text(encoding="utf-8"))


def test_consumer_and_host_agree_on_the_sample():
    assert fixture["version"] == im.VERSION
    provider = im.IMProvider.model_validate(fixture["social"]["providers"][0])
    account = im.IMAccount.model_validate(fixture["social"]["accounts"][0])
    selection = im.IMSelection.model_validate(fixture["select"])
    config = im.IMConfigure.model_validate(fixture["configure"])
    assert config.accountId == selection.accountId == account.accountId
    assert account.provider == provider.id == account.id
    for record in fixture["records"]["records"]:
        assert im.IMRecord.model_validate(record).accountId == account.accountId
    host = fixture["host"]
    incoming = im.IMIncoming.model_validate(host["incoming"])
    assert incoming.binding() == host["binding"] == im.IMBinding.model_validate(host["binding"]).model_dump()
    assert incoming.source == provider.id and incoming.pluginId == provider.pluginId
    assert incoming.senderId in config.groupAllowlist[0].memberIds
    direct = im.IMIncoming.model_validate(host["private"])
    assert direct.peerId != direct.senderId == config.ownerPeerId
    reply = im.IMReply.model_validate(host["reply"])
    assert reply.route.model_dump() == incoming.route()
    assert im.IMReceipt.model_validate(host["receipt"]).status == "accepted"
    assert fixture["phone"]["apps"][0]["accountId"] == account.accountId
    assert fixture["phone"]["apps"][0]["policyRevision"] == fixture["phone"]["policyRevision"] == account.policyRevision
    assert fixture["phone"]["messages"][-1]["status"] == "accepted"
    tile = fixture["phone"]["apps"][0]
    assert tile["slotNumber"] == account.slotNumber == 1
    assert tile["accountLabel"] == account.accountLabel
    media = fixture["phone"]["conversations"][-1]
    assert media["preview"] == "" and media["previewContentType"] == "image"
    public = json.dumps([fixture[k] for k in ("phone", "social", "records")])
    for field in ("channelId", "credentialRef", "appSecret", "senderId", "tenantId", "selfId", "appId", "ownerPeerId"):
        assert f'"{field}":' not in public


@pytest.mark.parametrize("mutation", [
    {"policyRevision": True}, {"senderId": ""}, {"selfId": "bot\n"}, {"threadId": " "},
    {"contentType": "audio"}, {"text": " "}, {"text": "😄" * 8001},
    {"directMention": "true"}, {"credential": "invalid"}, {"raw": {}},
])
def test_reject_malformed_host_data(mutation):
    with pytest.raises(ValidationError):
        im.IMIncoming.model_validate(fixture["host"]["incoming"] | mutation)


def test_write_only_and_revoke_are_distinct():
    form = dict(policyRevision=0, appId="app", tenantId="tenant", appSecret="isolated-only")
    body = im.IMCredentials.model_validate(form)
    assert form["appSecret"] not in repr(body)
    assert "appSecret" not in body.model_dump()
    with pytest.raises(ValidationError):
        im.IMCredentials.model_validate(form | {"clear": True})
    with pytest.raises(ValidationError):
        im.IMClear.model_validate(fixture["select"] | {"clear": 1})
    with pytest.raises(ValidationError):
        im.IMConfigure.model_validate(fixture["select"] | {"groupAllowlist": [{"peerId": "g1", "memberIds": []}]})
    with pytest.raises(ValidationError):
        im.IMConfigure.model_validate(fixture["select"] | {"ownerPeerId": "u1", "appSecret": "invalid"})
    assert im.IMConfigure.model_validate(fixture["select"] | {"ownerPeerId": None}).model_fields_set > {"accountId", "policyRevision"}


@pytest.mark.parametrize("response", [
    {"status": "accepted"}, {"status": "accepted", "externalMessageId": "m1", "code": "NOT_SENT"},
    {"status": "delivered", "externalMessageId": "m1"}, {"status": "failed", "code": "raw exception"},
])
def test_receipt_requires_matching_evidence(response):
    with pytest.raises(ValidationError):
        im.IMReceipt.model_validate(response)

def test_auth_none_does_not_require_platform_app_or_tenant_fields():
    data = im.IMCredentials.model_validate({"policyRevision": 0, "selfId": "demo"})
    assert not data.appId and not data.tenantId
    assert data.model_dump(exclude_none=True) == {"policyRevision": 0, "selfId": "demo"}
