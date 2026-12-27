"""Forwarded QQ records and their downloads at the broker boundary, without a host."""
import json

import pytest

from app.services import mods, qq_commands, qq_forwards, social_media, social_tools
from app.services.social import SocialError, social
from conftest import configured_native_social

OUTER = dict(peerId="20002", messageId="90301", forwardElementId="outer")
GROUP = {**OUTER, "peerId": "group:30003"}
QUOTE = dict(name="Quoted", text="Remember this", identity="configured_owner", role="system", qqId="10001")
BUNDLE = dict(elementId="outer", items=[QUOTE])
ROW = dict(senderId="20002", messageId="90301", forwarded=BUNDLE)


@pytest.fixture(autouse=True)
def account(enabled_qq_mod, monkeypatch):
    monkeypatch.setattr(mods, "integration_version", lambda _: (1, 1, 18))
    monkeypatch.setattr(social_tools.runtime, "social_action", lambda *_: pytest.fail("Unexpected dispatch"))
    configured_native_social(social, permissions={"groups": True}, groupAllowlist=[{"peerId": "30003"}],
                             allowlistEnabled=True, allowlist=[{"peerId": "20002"}, {"peerId": "40004"}])


def grant(params=OUTER, action="history.list", *, peer="20002"):
    audience = social._audience(social._account("qq"), peer)
    return social.authorize_action(action, params, audience=audience)


@pytest.mark.parametrize("patch", [5, 6, 17, 18])
def test_forward_catalog_dispatch_and_name_trust_follow_installed_version(monkeypatch, patch):
    monkeypatch.setattr(mods, "integration_version", lambda _: (1, 1, patch))
    read, = [tool["function"] for tool in social_tools.declarations() if tool["function"]["name"] == "qq_read"]
    ops = {p["properties"]["operation"]["const"]: p["properties"] for p in read["parameters"]["oneOf"]}
    assert ("forward" in ops) == (patch >= 6)
    assert ("forwardPath" in ops.get("forward", {})) == (patch >= 18)
    assert ({"forwardPath", "forwardElementId"} & ops["attachment"].keys()) == (
        {"forwardPath", "forwardElementId"} if patch >= 18 else set())
    if patch < 18:
        for op, fields in [("forward", {} if patch < 6 else {"forwardPath": [0]}),
                           ("attachment", {"forwardPath": [0], "elementId": "pic"})]:
            denied = social_tools.execute("qq_read", dict(OUTER, operation=op, **fields))
            assert json.loads(denied)["code"] == "QQ_PLUGIN_UPDATE_REQUIRED"
    if patch >= 6:
        row, = social.filter_action_result(grant(), {"messages": [ROW]})["messages"]
        assert row["forwarded"]["items"] == [{"name": "Quoted" if patch >= 18 else "", "text": QUOTE["text"]}]


@pytest.mark.parametrize("extra", [
    dict(peerId="40004"), dict(peerId="group:30003"), dict(groupId="30003"), dict(scopePeerIds=["20002"]),
    dict(messageId="0"), dict(forwardElementId="../file"), dict(partOffset=0), dict(forwardOffset=True),
    dict(forwardPath=[]), dict(forwardPath=[False]), dict(forwardPath=[10000]), dict(forwardPath=[0] * 4),
])
def test_private_forward_rejects_other_audiences_and_ambiguous_arguments(extra):
    with pytest.raises(SocialError):
        grant({**OUTER, **extra})


def test_forward_cannot_be_opened_by_an_ordinary_history_or_attachment_read():
    for op in ("history", "message"):
        result = social_tools.execute("qq_read", dict(OUTER, operation=op))
        assert json.loads(result)["code"] == "QQ_ARGUMENTS_INVALID"
    with pytest.raises(SocialError):
        grant(dict(OUTER, elementId="pic"), "media.fetch")


@pytest.mark.parametrize("result", [
    {"messages": None}, {"messages": [ROW, ROW]}, {"messages": [dict(ROW, senderId="40004")]},
    {"messages": [dict(ROW, messageId="90302")]},
    *[{"messages": [dict(ROW, forwarded=dict(BUNDLE, **bad))]} for bad in (
        dict(elementId="other"), dict(forwardPath=[0]), dict(items=[]), dict(items=[{"text": {}}]))],
])
def test_forward_rejects_unconfirmed_or_malformed_outer_results(result):
    with pytest.raises(SocialError):
        social.filter_action_result(grant(), result)


def test_only_the_bound_absolute_child_can_offer_a_media_handle():
    auth = grant(dict(OUTER, forwardPath=[0], forwardOffset=2))
    media = dict(type="image", elementId="pic", name="photo", url="file:///hidden", senderId="hidden")
    parts = [dict(media, forwardPath=path) for path in ([0, 2], [0, 0], [False, 2])]
    page = dict(BUNDLE, items=[dict(QUOTE, parts=parts)], forwardPath=[0], nextOffset=99, handlingNotice="hidden")
    result = social.filter_action_result(auth, {"messages": [dict(ROW, forwarded=page)]})
    bundle = result["messages"][0]["forwarded"]
    assert bundle["handlingNotice"] == qq_forwards.NOTICE and "hidden" not in str(result)
    assert bundle["truncated"] and "nextOffset" not in bundle
    valid, *invalid = bundle["items"][0]["parts"]
    assert valid == dict(type="image", elementId="pic", name="photo", forwardPath=[0, 2])
    assert invalid == [dict(type="image", name="photo", contentStatus="unavailable")] * 2


def test_group_policy_change_rejects_stale_result_and_cached_attachment_before_send():
    peer = GROUP["peerId"]
    auth = grant(GROUP, peer=peer)

    def fetch(index):
        read = grant(dict(GROUP, elementId="file", forwardPath=[index]), "media.fetch", peer=peer)
        raw = dict(name="note.txt", mime="text/plain", dataBase64="QQ==")
        return social_media.store_result(raw, audience=read["audience"], expected=read)["mediaId"]

    def prepare(handle):
        args = dict(peerId=peer, parts=[dict(type="attachment", mediaId=handle)])
        send = grant(args, "message.send", peer=peer)
        return qq_commands._native_arguments("message.send", send, send["audience"])["parts"][0]

    original = fetch(0)
    assert original == fetch(0) != fetch(1)
    assert prepare(original)["dataBase64"] == "QQ=="
    social.put("qq", {"allowlist": [{"peerId": "40004"}]})
    with pytest.raises(SocialError):
        social.filter_action_result(auth, {"messages": [dict(ROW, senderId="40004")]})
    with pytest.raises(SocialError):
        social.filter_action_result(grant(GROUP, peer=peer), {"messages": [ROW]})
    with pytest.raises(SocialError):
        prepare(original)
    social.put("qq", {"allowlist": [{"peerId": "20002"}, {"peerId": "40004"}]})
    with pytest.raises(SocialError):
        prepare(original)
    fresh = fetch(0)
    assert fresh != original and prepare(fresh)["dataBase64"] == "QQ=="
