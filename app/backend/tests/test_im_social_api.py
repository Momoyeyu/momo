"""IM v1 settings through the local ASGI app. No startup, native host or network."""
import json

import pytest

from app.contracts import im
from app.core import state
from app.core.plugin_host import HostError
from app.core.private_profile import store_directory
from app.services import mods
from app.services.coordinator import runtime
from im_fixtures import (
    APP, BOT, FORM, GROUP, MOCK, OFFLINE, OWNER, RAW, ROOT, SECOND, SECRET, SELF, TENANT,
    assert_private, by_id, channel, client as client, connect, credential_records, denied,
    descriptors, grant, host as host, ok, save, select,
)


def test_listing_is_passive_and_offline_bot_uses_only_its_declared_fields(client, host):
    result = ok(client.get(ROOT))
    providers = {row["id"]: row for row in result["providers"]}
    assert providers["feishu"] == MOCK["social"]["providers"][0]
    assert providers["fixture"]["fields"] == ["selfId", "ownerPeerId"]
    assert "qq" in providers
    assert not by_id(client)
    assert not (host.probes or host.connects or host.stops)
    form = {"selfId": SELF, "policyRevision": 0}
    for extra in ({"appId": APP}, {"tenantId": TENANT}, {"appSecret": SECRET}, {"ownerPeerId": OWNER}):
        denied(client.post(OFFLINE + "/credentials", json=form | extra), "CONFIG")
    slot = save(client, form, OFFLINE)
    assert not slot["hasCredential"] and slot["selfIdHint"]
    assert not slot.get("appIdHint") and not slot.get("tenantIdHint")
    denied(client.post(OFFLINE + "/credentials", json=form), "STALE_CONFIG")
    denied(client.put(OFFLINE, json=select(slot) | {"permissions": {"groups": True}}), "UNSUPPORTED")
    denied(client.put(OFFLINE, json=select(slot) | {"groupAllowlist": [GROUP]}), "UNSUPPORTED")
    slot = grant(client, slot, OFFLINE, ownerPeerId=OWNER)
    active = connect(client, slot, OFFLINE)
    assert not host.probes and not credential_records()
    body, = host.connects
    assert set(body) == {"binding", "policy"}
    binding = im.IMBinding.model_validate(body["binding"])
    assert (binding.source, binding.pluginId, binding.selfId) == ("fixture", "momo-fixture", SELF)
    assert binding.accountId == active["accountId"]
    assert body["policy"]["ownerPeerId"] == OWNER
    view = by_id(client)[active["accountId"]]
    assert binding.tenantId not in json.dumps(view) and binding.appId not in json.dumps(view)


def test_enrollment_requires_a_probe_then_separate_explicit_grants(client, host):
    for field in ("appId", "tenantId", "appSecret"):
        incomplete = {k: v for k, v in FORM.items() if k != field}
        denied(client.post(BOT + "/credentials", json=incomplete), "CONFIG", "AUTH_FAILED")
    assert not host.probes and not credential_records()
    slot = save(client)
    assert host.probes == [{"pluginId": "momo-feishu", "appId": APP, "tenantId": TENANT, "credential": SECRET}]
    assert slot["policyRevision"] == 1 and slot["hasCredential"]
    assert all(slot.get(k + "Hint") for k in ("appId", "tenantId", "selfId"))
    assert not slot.get("ownerPeerIdHint")
    assert by_id(client) == {slot["accountId"]: slot}
    denied(client.post(BOT + "/connect", json=select(slot)), "PERMISSION_DENIED")
    assert not host.connects
    assert ok(client.get(BOT + "/records", params={"accountId": slot["accountId"]})) == {"records": []}
    ok(client.get("/api/state"))
    owner = grant(client, slot, ownerPeerId=OWNER)
    assert owner["ownerPeerIdHint"] and not owner["enabled"]
    both = grant(client, owner, permissions={"groups": True}, groupAllowlist=[GROUP])
    assert both["ownerPeerIdHint"] == owner["ownerPeerIdHint"]
    active = connect(client, both)
    req, = host.connects
    assert set(req) == {"binding", "policy", "credential"}
    binding = im.IMBinding.model_validate(req["binding"])
    assert req["credential"] == SECRET
    assert (binding.source, binding.appId, binding.tenantId, binding.selfId) == ("feishu", APP, TENANT, SELF)
    assert (binding.accountId, binding.policyRevision) == (active["accountId"], active["policyRevision"])
    assert req["policy"] == {"permissions": {"receive": True, "reply": True, "groups": True},
                             "ownerPeerId": OWNER, "groupAllowlist": [{"peerId": "g1", "memberIds": ["u1"]}]}
    assert binding.channelId not in json.dumps(by_id(client))


@pytest.mark.parametrize("patch", [
    {"appSecret": "   "}, {"appSecret": None}, {"appSecret": []}, {"appSecret": {"value": SECRET}},
    {"appSecret": SECRET * 200}, {"appSecret": [SECOND]}, {"appSecret": SECRET + "\x00"},
    {"appSecret": SECRET + "\n"}, {"appSecret": SECRET + "\u200b"}, {"policyRevision": True},
    {"tenantId": "bad\n"}, {"clear": True}, {"credentialRef": "cred_" + "a" * 32},
    {"pluginId": "momo-qq"}, {"policyRevision": 1}, {"enabled": True},
])
def test_bad_credential_requests_are_safe_before_any_probe(client, host, patch):
    denied(client.post(BOT + "/credentials", json=FORM | patch), "CONFIG", "AUTH_FAILED")
    assert not by_id(client)
    assert not host.probes and not credential_records()


def test_local_capability_and_no_query_on_the_credential_port(client, host, monkeypatch):
    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "local-only-desktop-token")
    response = client.post(BOT + "/credentials", json=FORM)
    assert response.status_code == 403
    assert_private(response.text)
    client.headers["x-momo-token"] = "local-only-desktop-token"
    denied(client.post(BOT + "/credentials?policyRevision=0", json=FORM), "CONFIG")
    assert not host.probes and not credential_records()
    save(client)
    assert len(host.probes) == 1


@pytest.mark.parametrize(("result", "code"), [
    (HostError(RAW), "CONNECTION_FAILED"),
    (HostError("RATE_LIMITED"), "RATE_LIMITED"),
    ({"code": "AUTH_FAILED", "access_token": RAW}, "AUTH_FAILED"),
    ({"code": [RAW]}, "CONNECTION_FAILED"),
    (None, "AUTH_FAILED"),
    ({"actualSelfId": []}, "AUTH_FAILED"),
    ({"actualSelfId": "other"}, "IDENTITY_MISMATCH"),
])
def test_probe_failure_never_creates_even_a_partial_slot(client, host, result, code):
    host.probe = result
    denied(client.post(BOT + "/credentials", json=FORM | {"selfId": SELF}), code)
    assert len(host.probes) == 1 and not credential_records()
    assert not by_id(client)


def test_duplicate_app_cross_provider_and_stale_requests_do_not_touch_live_transport(client, host):
    first = save(client)
    active = connect(client, grant(client, first, ownerPeerId=OWNER))
    duplicate = FORM | {"tenantId": "different-tenant", "appSecret": SECOND}
    denied(client.post(BOT + "/credentials", json=duplicate), "STALE_CONFIG")
    for endpoint in ("/connect", "/disconnect"):
        denied(client.post(BOT + endpoint, json=select(first)), "STALE_CONFIG")
        denied(client.post(OFFLINE + endpoint, json=select(active)), "STALE_CONFIG")
    denied(client.put(BOT, json=select(first) | {"ownerPeerId": None}), "STALE_CONFIG")
    denied(client.post(BOT + "/credentials", json=select(first) | {"clear": True}), "STALE_CONFIG")
    for identity in ({"appId": "different-app"}, {"tenantId": "different-tenant"}):
        denied(client.post(BOT + "/credentials", json=FORM | select(active) | identity), "IDENTITY_MISMATCH")
    assert by_id(client) == {active["accountId"]: active}
    assert len(host.probes) == len(host.connects) == len(credential_records()) == 1
    assert not host.stops


def test_rotation_failure_keeps_current_secret_and_success_revokes_it_and_all_grants(client, host):
    before = grant(client, save(client), ownerPeerId=OWNER, permissions={"groups": True}, groupAllowlist=[GROUP])
    live = connect(client, before)
    replacement = FORM | select(live) | {"appSecret": SECOND}
    denied(client.post(BOT + "/credentials", json=replacement | {"selfId": "wrong-bot"}), "IDENTITY_MISMATCH")
    host.probe = {"actualSelfId": "wrong-bot"}
    denied(client.post(BOT + "/credentials", json=replacement), "IDENTITY_MISMATCH")
    host.probe = HostError(RAW)
    denied(client.post(BOT + "/credentials", json=replacement), "CONNECTION_FAILED")
    assert not host.stops and by_id(client)[live["accountId"]] == live
    original, = credential_records()
    assert original["secret"] == {"appSecret": SECRET} and not original["revoked"]
    host.probe = {"actualSelfId": SELF}
    fresh = save(client, replacement)
    assert fresh["policyRevision"] > live["policyRevision"] and fresh["accountId"] == live["accountId"]
    assert not fresh.get("ownerPeerIdHint") and not fresh["groupAllowlist"] and not fresh["permissions"]["groups"]
    assert host.stops == [channel(host.connects[0])]
    assert SECRET not in json.dumps(credential_records())
    denied(client.post(BOT + "/credentials", json=replacement), "STALE_CONFIG")
    denied(client.post(BOT + "/connect", json=select(fresh)), "PERMISSION_DENIED")
    connect(client, grant(client, fresh, ownerPeerId=OWNER))
    assert [request["credential"] for request in host.connects] == [SECRET, SECOND]
    assert len({request["binding"]["channelId"] for request in host.connects}) == 2


def test_two_slots_have_separate_stop_and_credential_clear_boundaries(client, host):
    first = connect(client, grant(client, save(client), ownerPeerId=OWNER))
    second_form = FORM | {"appId": "fixture-second-app", "appSecret": SECOND}
    host.probe = {"actualSelfId": "fixture-bot-two"}
    second = connect(client, grant(client, save(client, second_form), ownerPeerId=OWNER))
    assert first["accountId"] != second["accountId"]
    assert len(host.connects) == 2 and not host.stops
    stopped = ok(client.post(BOT + "/disconnect", json=select(first)))
    assert not stopped["enabled"] and stopped["configured"] and stopped["hasCredential"]
    assert host.stops == [channel(host.connects[0])]
    assert by_id(client)[second["accountId"]] == second
    clear = select(second) | {"clear": True}
    for patch in ({"clear": 1}, {"appSecret": SECRET}, {"keepCredentials": True}):
        denied(client.post(BOT + "/credentials", json=clear | patch), "CONFIG")
    cleared = ok(client.post(BOT + "/credentials", json=clear))
    assert cleared["accountId"] == second["accountId"] and cleared["policyRevision"] > second["policyRevision"]
    assert not any(cleared[k] for k in ("enabled", "configured", "hasCredential", "groupAllowlist"))
    assert not any(cleared["permissions"].values()) and not cleared.get("ownerPeerIdHint")
    assert host.stops == [channel(request) for request in host.connects]
    assert SECOND not in json.dumps(credential_records())
    denied(client.post(BOT + "/connect", json=select(cleared)), "AUTH_FAILED")
    connect(client, stopped)
    assert host.connects[-1]["credential"] == SECRET and host.connects[-1]["binding"]["selfId"] == SELF


@pytest.mark.parametrize("patch", [
    {"ownerPeerId": SELF}, {"groupAllowlist": [{"peerId": "g1", "memberIds": [SELF]}]},
    {"ownerPeerId": " "}, {"groupAllowlist": None}, {"permissions": None}, {"permissions": {"groups": 1}},
    {"permissions": {"groups": True, "reply": False}}, {"groupAllowlist": [GROUP, GROUP]},
    {"groupAllowlist": [{"peerId": "g1", "memberIds": []}]},
    {"groupAllowlist": [{"peerId": "g1", "memberIds": ["u1", "u1"]}]},
    {"groupAllowlist": [{"peerId": "g1", "memberIds": [str(n) for n in range(201)]}]},
    {"channelId": "new-connection"}, {"appSecret": SECOND},
])
def test_malformed_or_widened_grants_leave_active_policy_untouched(client, host, patch):
    live = connect(client, grant(client, save(client), ownerPeerId=OWNER))
    denied(client.put(BOT, json=select(live) | patch), "CONFIG")
    assert not host.stops and len(host.connects) == 1
    assert by_id(client)[live["accountId"]] == live


def test_group_only_grant_never_implies_owner_and_last_revocation_stops_the_bot(client, host):
    slot = grant(client, save(client), permissions={"groups": True})
    denied(client.post(BOT + "/connect", json=select(slot)), "PERMISSION_DENIED")
    group = grant(client, slot, groupAllowlist=[GROUP])
    live = connect(client, group)
    assert "ownerPeerId" not in host.connects[0]["policy"]
    current = grant(client, live, permissions={"groups": False}, groupAllowlist=[])
    assert not current["enabled"] and not current["groupAllowlist"]
    assert host.stops == [channel(host.connects[0])]
    denied(client.post(BOT + "/connect", json=select(current)), "PERMISSION_DENIED")
    renewed = connect(client, grant(client, current, ownerPeerId=OWNER))
    disconnected = grant(client, renewed, ownerPeerId=None)
    assert not disconnected["enabled"] and not disconnected.get("ownerPeerIdHint")
    assert host.stops == [channel(request) for request in host.connects]


def test_empty_policy_update_cannot_churn_a_live_connection(client, host):
    live = connect(client, grant(client, save(client), ownerPeerId=OWNER))
    denied(client.put(BOT, json=select(live)), "CONFIG")
    assert not host.stops and len(host.connects) == 1
    assert by_id(client)[live["accountId"]] == live


def test_group_revocation_does_not_require_removing_the_owner_first(client, host):
    slot = grant(client, save(client), ownerPeerId=OWNER, permissions={"groups": True}, groupAllowlist=[GROUP])
    active = connect(client, slot)
    direct_only = grant(client, active, groupAllowlist=[])
    assert direct_only["enabled"] and not direct_only["groupAllowlist"]
    assert direct_only["ownerPeerIdHint"] == slot["ownerPeerIdHint"]
    assert host.stops == [channel(host.connects[0])]
    assert host.connects[-1]["policy"]["groupAllowlist"] == []
    assert host.connects[-1]["policy"]["ownerPeerId"] == OWNER
    runtime.event("channel.status", {**channel(host.connects[0]), "status": "attention_required", "code": RAW})
    assert by_id(client)[active["accountId"]] == direct_only


@pytest.mark.parametrize("patch", [
    {"granted": ["receive"]}, {"declared": ["reply"]}, {"expiresAt": 1}, {"revoked": True},
    {"pluginId": "momo-other"}, {"provider": "fixture"}, {"accountKey": "other-account"}, None,
    {"secret": {"appSecret": 123}}, {"secret": {"appSecret": "  "}}, {"secret": {"appSecret": []}},
    {"secret": {"appSecret": [SECRET]}}, {"secret": {"appSecret": SECRET * 200}}, {"secret": SECRET},
    {"secret": {"appSecret": SECRET + "\x00"}}, {"secret": {"appSecret": SECRET + "\u200b"}},
])
def test_lost_or_foreign_private_grant_cannot_start_or_enable_a_connection(client, host, patch):
    # Simulate an independently revoked or expired grant in the disposable private profile.
    slot = grant(client, save(client), ownerPeerId=OWNER)
    path, = store_directory(state.DATA_DIR, "credentials").glob("cred_*.json")
    if patch is None:
        path.unlink()
    else:
        original = json.loads(path.read_text(encoding="utf-8"))
        path.write_text(json.dumps(original | patch), encoding="utf-8")
    denied(client.post(BOT + "/connect", json=select(slot)), "AUTH_FAILED")
    assert not host.connects
    current = by_id(client)[slot["accountId"]]
    assert not current["enabled"] and current["status"] != "connected"
    assert select(current) == select(slot)


@pytest.mark.parametrize("failure", [HostError(RAW), {"status": RAW}, {"status": "attention_required", "code": RAW}])
def test_failed_transport_exposes_only_a_closed_code_and_cannot_self_restore(client, host, failure):
    host.connected = failure
    row = connect(client, grant(client, save(client), ownerPeerId=OWNER))
    assert (row["status"], row["code"]) == ("attention_required", "CONNECTION_FAILED")
    runtime.event("channel.status", {**channel(host.connects[0]), "status": "connected"})
    assert by_id(client)[row["accountId"]] == row


def test_probe_completed_after_mod_was_unregistered_cannot_publish_credentials(client, host, monkeypatch):
    request = host.request

    def remove_during_probe(method, params, **kwargs):
        result = request(method, params, **kwargs)
        monkeypatch.setattr(mods, "im_providers", lambda: [])
        return result

    monkeypatch.setattr(host, "request", remove_during_probe)
    denied(client.post(BOT + "/credentials", json=FORM), "STALE_CONFIG")
    monkeypatch.setattr(mods, "im_providers", descriptors)
    assert not credential_records() and not by_id(client)


def test_failed_stop_blocks_only_that_slot_until_host_confirms_shutdown(client, host):
    live = connect(client, grant(client, save(client), ownerPeerId=OWNER))
    host.stopped = HostError(RAW)
    denied(client.post(BOT + "/disconnect", json=select(live)), "CONNECTION_FAILED")
    current = by_id(client)[live["accountId"]]
    assert not current["enabled"] and current["code"] == "CONNECTION_FAILED"
    assert current["status"] == "attention_required"
    runtime.event("channel.status", {**channel(host.connects[0]), "status": "connected"})
    assert by_id(client)[live["accountId"]] == current
    other = save(client, {"selfId": SELF, "policyRevision": 0}, OFFLINE)
    offline = connect(client, grant(client, other, OFFLINE, ownerPeerId=OWNER), OFFLINE)
    assert len(host.connects) == 2
    host.stopped = {"stopped": True}
    stopped = ok(client.post(BOT + "/disconnect", json=select(current)))
    assert not stopped["enabled"] and not stopped.get("code")
    assert by_id(client)[other["accountId"]] == offline
    assert host.stops == [channel(host.connects[0])] * 2


def test_mod_revocation_clears_all_its_slots_but_not_a_different_provider(client, host):
    live = connect(client, grant(client, save(client), ownerPeerId=OWNER))
    host.probe = {"actualSelfId": "second-bot"}
    second = save(client, FORM | {"appId": "fixture-2", "appSecret": SECOND})
    offline = save(client, {"selfId": SELF, "policyRevision": 0}, OFFLINE)
    other = connect(client, grant(client, offline, OFFLINE, ownerPeerId=OWNER), OFFLINE)
    runtime.im.forget_mod("momo.feishu")
    snapshot = by_id(client)
    assert snapshot[other["accountId"]] == other
    for previous in (live, second):
        current = snapshot[previous["accountId"]]
        assert not current["configured"] and not current["enabled"] and not current["hasCredential"]
        denied(client.post(BOT + "/connect", json=select(previous)), "STALE_CONFIG")
    assert all(not record["secret"] for record in credential_records())


@pytest.mark.parametrize("extra_grants", [False, True])
def test_expired_credential_cannot_prevent_owner_revocation(client, host, extra_grants):
    extra = {"permissions": {"groups": True}, "groupAllowlist": [GROUP]} if extra_grants else {}
    live = connect(client, grant(client, save(client), ownerPeerId=OWNER, **extra))
    path, = store_directory(state.DATA_DIR, "credentials").glob("cred_*.json")
    record = json.loads(path.read_text(encoding="utf-8"))
    path.write_text(json.dumps(record | {"expiresAt": 1}), encoding="utf-8")
    revoked = grant(client, live, ownerPeerId=None)
    assert not revoked.get("ownerPeerIdHint") and not revoked["enabled"]
    assert revoked["groupAllowlist"] == live["groupAllowlist"]
    assert host.stops == [channel(host.connects[0])] and len(host.connects) == 1
    cleared = ok(client.post(BOT + "/credentials", json=select(revoked) | {"clear": True}))
    assert not cleared["hasCredential"] and not cleared["configured"]
    assert all(not record["secret"] for record in credential_records())


def test_unknown_or_native_provider_cannot_reuse_a_bot_secret(client, host):
    for provider in ("qq", "wechat", "virtual", "no-such-provider"):
        denied(client.post(ROOT + "/" + provider + "/credentials", json=FORM), "CONFIG")
    assert not host.probes and not credential_records()


def test_malformed_json_and_wrong_endpoint_cannot_echo_input_or_change_policy(client, host):
    live = connect(client, grant(client, save(client), ownerPeerId=OWNER))
    invalid = json.dumps(FORM)[:-1]
    denied(client.post(BOT + "/credentials", content=invalid, headers={"Content-Type": "application/json"}), "CONFIG")
    for endpoint in ("/connect", "/disconnect", "/reconcile"):
        denied(client.post(BOT + endpoint, json=select(live) | {"appSecret": SECOND}), "CONFIG")
    assert not host.stops and by_id(client)[live["accountId"]] == live


def test_records_and_wait_resolution_cannot_cross_provider_scope(client, host):
    slot = save(client)
    choice = select(slot)
    command = {"commandId": "mock-command", "outcome": "closed_unknown"}
    denied(client.get(BOT + "/records"), "CONFIG")
    denied(client.get(OFFLINE + "/records", params={"accountId": slot["accountId"]}), "STALE_CONFIG")
    denied(client.post(OFFLINE + "/reconcile", json=choice | command), "STALE_CONFIG")
    denied(client.post(BOT + "/reconcile", json=choice | command), "STALE_CONFIG")
    denied(client.post(BOT + "/reconcile", json=choice | command | {"outcome": "completed"}), "CONFIG")
    assert not host.stops and not host.connects and by_id(client)[slot["accountId"]] == slot
