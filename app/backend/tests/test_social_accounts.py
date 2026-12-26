import io
import zipfile

import pytest

from app.services.social import SocialAccounts, SocialError
from conftest import configured_native_social, set_qq_owner

pytestmark = pytest.mark.usefixtures("enabled_qq_mod")


def test_qq_defaults_to_native_without_bridge_configuration():
    store = SocialAccounts()
    account = store.get("qq")
    assert account["transport"] == "managed"
    assert not {"endpoint", "token", "hasCredential", "credentialRef"}.intersection(account)
    for field in ("endpoint", "token"):
        with pytest.raises(SocialError, match="Unknown account field"):
            store.put("qq", {field: "removed"})
    with pytest.raises(SocialError, match="Unsupported QQ transport"):
        store.connect("qq", transport="external")


@pytest.mark.parametrize("stored_transport", ["external", None])
def test_disposable_external_configuration_cannot_reach_native_business_or_resolve_credentials(stored_transport):
    store = SocialAccounts()
    old = {**store._default("qq"), "transport": "external", "enabled": True,
           "endpoint": "ws://127.0.0.1:3001", "token": "unused-old-secret", "credentialRef": "old-ref"}
    if stored_transport is None:
        old.pop("transport")
    store._write({"qq": old})
    account = store.get("qq")
    assert account["transport"] == "managed"
    assert account["enabled"] is False
    assert not {"endpoint", "token", "hasCredential", "credentialRef"}.intersection(account)
    assert store.host_configs() == []


def configured(store, provider="qq", **changes):
    assert provider == "qq"
    return configured_native_social(store, **{"permissions": {"receive": True, "reply": True}, **changes})


def event(**changes):
    return {"source": "qq", "accountId": "qq-main", "selfId": "10001",
            "peerId": "20002", "senderId": "20002", "conversationKind": "private",
            "externalMessageId": "message-1", "text": "hello", **changes}


def test_retired_provider_configuration_and_persisted_account_cannot_execute():
    from app.core.credentials import credentials
    store = SocialAccounts()
    configured(store)
    ref = credentials.put(provider="wechat", account_key="wechat-old", plugin_id="momo-wechat", secret={"token": "isolated-retired-fixture"}, declared_scopes=["connect"], granted_scopes=["connect"])
    credential_stat = credentials._path(ref).stat()
    retired = {**store._read()["qq"], "provider": "wechat", "id": "momo-wechat", "accountId": "wechat-old", "credentialRef": ref}
    store._write({**store._read(), "wechat": retired})
    assert [row["provider"] for row in store.list_accounts()["accounts"]] == ["qq"]
    assert [row["type"] for row in store.host_configs()] == ["qq"]
    assert store.authorize_event(event(source="wechat", accountId="wechat-old")) is None
    with pytest.raises(SocialError, match="Unsupported"):
        store.put("wechat", {"enabled": True})
    with pytest.raises(SocialError):
        store.authorize_send("wechat-old", "20002", retired["policyRevision"], audience=store._audience(retired, "20002"))
    store.put("qq", {"allowlistEnabled": True})
    assert store._read()["wechat"] == retired, "retirement preserves stored private account metadata"
    after = credentials._path(ref).stat()
    assert (after.st_ino, after.st_size, after.st_mtime_ns) == (credential_stat.st_ino, credential_stat.st_size, credential_stat.st_mtime_ns)
    assert credentials.metadata(ref)["provider"] == "wechat", "the retired credential is retained without revocation"


def test_optional_allowlist_is_strict_only_when_enabled():
    store = SocialAccounts()
    account = configured(store, allowlist=[{"peerId": "99999"}])
    admitted = store.authorize_event(event(policyRevision=account["policyRevision"]))
    assert admitted["audience"] != "owner"
    store.put("qq", {"allowlistEnabled": True})
    assert store.authorize_event(event()) is None
    store.put("qq", {"allowlist": []})
    assert store.authorize_event(event()) is None
    store.put("qq", {"allowlistEnabled": False})
    assert store.authorize_event(event()) is not None


def test_identity_permissions_revision_and_echo_are_rechecked():
    store = SocialAccounts()
    account = configured(store)
    rev = account["policyRevision"]
    assert store.authorize_send("qq-main", "20002", rev, audience=store.authorize_event(event())["audience"])["provider"] == "qq"
    assert store.authorize_event(event(selfId="wrong")) is None
    assert store.authorize_event(event(senderId="10001")) is None
    assert store.authorize_event(event(conversationKind="group")) is None
    audience = store.authorize_event(event())["audience"]
    store.put("qq", {"allowlistEnabled": True, "allowlist": []})
    with pytest.raises(SocialError):
        store.authorize_send("qq-main", "20002", rev, audience=audience)
    with pytest.raises(SocialError):
        store.authorize_send("qq-main", "20002", rev + 1, audience=audience)


def test_native_account_configuration_is_outside_default_export():
    from app.services.archive import export_data
    store = SocialAccounts()
    account = configured(store, accountId="private-social-account")
    assert not {"endpoint", "token", "hasCredential", "credentialRef"}.intersection(account)
    assert "credential" not in store.host_configs()[0]
    store.put("qq", {"permissions": {"receive": True, "reply": True}})
    assert store.host_configs()[0]["transport"] == "managed"
    with zipfile.ZipFile(io.BytesIO(export_data())) as archive:
        assert all(b"private-social-account" not in archive.read(name) for name in archive.namelist())


def test_direct_owner_setting_matches_only_accepted_sender_and_survives_restart():
    store = SocialAccounts()
    configured(store)
    set_qq_owner(store, "20002")
    assert SocialAccounts().get("qq")["ownerPeerId"] == "20002"
    assert store.authorize_event(event())["audience"] == "owner"
    assert store.authorize_event(event(senderId="33333", peerId="33333", text="owner:20002"))["audience"] != "owner"
    configured(store, expectedSelfId="10003")
    assert store.get("qq")["ownerPeerId"] is None


def test_no_fake_permissions_or_unsafe_endpoint_credentials():
    store = SocialAccounts()
    with pytest.raises(SocialError):
        configured(store, endpoint="ws://secret:password@127.0.0.1:3001")
    with pytest.raises(SocialError):
        configured(store, permissions={"receive": True, "reply": True, "unreviewed": True})
    with pytest.raises(SocialError):
        configured(store, ownerPeerId="20002")


def test_disabled_or_quarantined_account_has_no_business_authority():
    store = SocialAccounts()
    configured(store)
    store.quarantine("qq")
    assert not store.host_configs()
    assert store.authorize_event(event()) is None
    assert store.get("qq")["status"] == "quarantined"
    with pytest.raises(SocialError):
        store.authorize_send("qq-main", "20002", store.get("qq")["policyRevision"], audience="owner")


def test_profile_isolation_keeps_social_accounts_separate(tmp_path, monkeypatch):
    from app.core import state
    store = SocialAccounts()
    configured(store)
    monkeypatch.setattr(state, "DATA_DIR", tmp_path / "another-profile")
    assert store.get("qq")["enabled"] is False
    assert "hasCredential" not in store.get("qq")


def test_canonical_profile_alias_can_read_private_account_storage(tmp_path, monkeypatch):
    from app.core import state
    parent = tmp_path / "actual"
    parent.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(parent, target_is_directory=True)
    monkeypatch.setattr(state, "DATA_DIR", alias / "life")
    store = SocialAccounts()
    assert len(store.list_accounts()["accounts"]) == 1
    configured(store)
    monkeypatch.setattr(state, "DATA_DIR", parent / "life")
    assert store.get("qq")["enabled"] is True


def test_owner_edit_revokes_stale_turns_and_cannot_overwrite_concurrent_edits():
    from app.services.social import QQAccountChanged
    store = SocialAccounts()
    configured(store)
    before = set_qq_owner(store, "20002")
    assert set_qq_owner(store, "20002")["policyRevision"] == before["policyRevision"]
    after = set_qq_owner(store, "33333")
    assert after["policyRevision"] > before["policyRevision"]
    assert store.authorize_event(event(policyRevision=before["policyRevision"])) is None
    with pytest.raises(SocialError):
        store.authorize_send("qq-main", "20002", before["policyRevision"], audience="owner")
    with pytest.raises(QQAccountChanged):
        set_qq_owner(store, "44444", before)
    assert store.get("qq")["ownerPeerId"] == "33333"
    assert set_qq_owner(store, None)["ownerPeerId"] is None


def test_owner_setting_preserves_contact_allowlist_and_ignores_old_challenge():
    store = SocialAccounts()
    configured(store, allowlistEnabled=True, allowlist=[])
    data = store._read()
    data["qq"].update(ownerPeerId="20002", ownerChallenge={"peerId": "33333"})
    store._write(data)
    assert store.get("qq")["ownerPeerId"] == "20002"
    assert "ownerChallenge" not in store._account("qq")
    set_qq_owner(store, "33333")
    assert store.authorize_event(event(senderId="33333", peerId="33333")) is None
    assert "ownerChallenge" not in store._path().read_text()


def test_first_login_is_quiet_until_owner_or_a_scope_is_selected():
    store = SocialAccounts()
    assert store.get("qq")["ownerOnly"]
    # Bypass only the network, leaving the default scope intact.
    item = store._default("qq")
    item.update(enabled=True, expectedSelfId="10001")
    store._write({"qq": item})
    assert store.authorize_event(event()) is None
    assert store.host_configs()[0]["allowlistEnabled"]
    assert store.host_configs()[0]["allowlist"] == []
    set_qq_owner(store, "20002")
    assert store.authorize_event(event())["audience"] == "owner"
    assert store.host_configs()[0]["allowlist"] == ["20002"]
    assert store.authorize_event(event(peerId="33333",senderId="33333",nickname="主人",remark="主人")) is None
    set_qq_owner(store, "33333")
    assert store.authorize_event(event()) is None
    store.put("qq", {"allowlist":[{"peerId":"20002"}]})
    assert store.authorize_event(event()) is None
    store.put("qq", {"ownerOnly":False,"allowlistEnabled":True})
    assert store.authorize_event(event())["audience"] != "owner"
    set_qq_owner(store, None)
    store.put("qq", {"ownerOnly":True})
    assert store.authorize_event(event()) is None


def test_owner_only_matches_the_group_speaker_but_never_gives_a_group_private_authority():
    store = SocialAccounts()
    configured(store, ownerOnly=True, permissions={"groups":True}, groupAllowlist=[{"peerId":"30003"}])
    set_qq_owner(store, "20002")
    group = event(conversationKind="group",peerId="group:30003",groupId="30003",mentionedSelf=True)
    admitted = store.authorize_event(group)
    assert admitted["audience"] != "owner" and admitted["allowReply"]
    assert store.authorize_event({**group,"senderId":"33333"}) is None
    auth = store.authorize_action("history.list", {"peerId":"group:30003"}, audience=admitted["audience"])
    visible=store.filter_action_result(auth, {"messages":[
        {"senderId":"33333","messageId":"11","text":"not allowed"},
        {"senderId":"20002","messageId":"12","text":"owner"},
    ]})
    assert [msg["messageId"] for msg in visible["messages"]]==["12"]


@pytest.mark.parametrize("scope", [
    {}, {"ownerOnly": False}, {"allowlistEnabled": None},
    {"ownerOnly": False, "allowlistEnabled": 0},
    {"ownerOnly": None, "allowlistEnabled": False},
])
def test_migration_never_turns_an_ambiguous_scope_into_everyone(scope):
    store = SocialAccounts()
    original = store._default("qq")
    del original["ownerOnly"], original["allowlistEnabled"]
    original.update(scope, enabled=True, expectedSelfId="10001", ownerPeerId="33333",
                    allowlist=[{"peerId": "44444", "label": "keep"}])
    store._write({"qq": original})
    before = store._path().read_bytes()

    assert store.authorize_event(event()) is None
    restored = store.get("qq")
    assert not restored["enabled"] and restored["ownerOnly"]
    assert restored["allowlist"] == original["allowlist"]
    assert store._path().read_bytes() == before
    assert store.host_configs() == []
    assert store.native_restore_binding() is None


@pytest.mark.parametrize("grants", [None, [], {"groups": "false", "proactive": "false", "friendRequests": 1}])
def test_invalid_saved_grants_never_enable_optional_qq_tools(grants):
    store = SocialAccounts()
    configured(store, groupAllowlist=[{"peerId": "30003"}])
    data = store._read()
    data["qq"]["permissions"] = grants
    store._write(data)

    saved = store.get("qq")
    assert saved["permissions"]["receive"]
    assert not any(saved["permissions"][name] for name in ("groups", "proactive", "friendRequests"))
    group = event(conversationKind="group", peerId="group:30003", groupId="30003", mentionedSelf=True)
    assert store.authorize_event(group) is None


@pytest.mark.parametrize("broken", [None, [None], [{}], [{"peerId": []}]])
def test_invalid_saved_allowlist_does_not_open_scope_or_break_settings(broken):
    store = SocialAccounts()
    configured(store, allowlistEnabled=True)
    data = store._read()
    data["qq"].update(allowlist=broken, groupAllowlist=broken)
    store._write(data)
    before = store._path().read_bytes()

    assert store.authorize_event(event()) is None
    assert store.get("qq")["allowlistEnabled"] is True
    assert store.get("qq")["allowlist"] == []
    assert store.get("qq")["groupAllowlist"] == []
    assert store._path().read_bytes() == before
    assert store.put("qq", {"allowlist": [{"peerId": "20002"}]})["allowlistEnabled"]
    assert store.authorize_event(event()) is not None


@pytest.mark.parametrize("changes", [
    {"enabled": "false"}, {"quarantined": None},
    {"proactivePolicy": {"quietStart": []}}, {"proactivePolicy": None},
])
def test_invalid_saved_login_or_rate_limit_cannot_authorize_outbound_activity(changes):
    store = SocialAccounts()
    configured(store, permissions={"proactive": True}, proactivePolicy={"recipientIds": ["20002"]})
    data = store._read()
    data["qq"].update(changes)
    store._write(data)
    saved = store.get("qq")
    if "proactivePolicy" in changes:
        assert saved["enabled"] and not saved["permissions"]["proactive"]
    else:
        assert not store.host_configs()
        assert store.native_restore_binding() is None
    with pytest.raises(SocialError):
        store.authorize_action("private.send", {"peerId": "20002", "text": "test"}, local_owner=True)


def test_existing_scopes_survive_upgrade_and_identical_saves_do_not_revoke_turns():
    store = SocialAccounts()
    for enabled in (True, False):
        configured(store,allowlistEnabled=enabled,allowlist=[{"peerId":"40004"}])
        data=store._read()
        data["qq"].pop("ownerOnly")
        store._write(data)
        previous = store.get("qq")
        assert not previous["ownerOnly"]
        assert bool(store.authorize_event(event())) is not enabled
        assert store.put("qq",{"allowlistEnabled":enabled})["policyRevision"] == previous["policyRevision"]


def test_different_native_logins_never_share_private_or_group_memory():
    import json, hashlib
    store = SocialAccounts()
    configured(store)
    original = store._account("qq")
    other = {**original,"expectedSelfId":"99999"}
    for peer in ("22222", "group:33333"):
        assert store._audience(original,peer) != store._audience(other,peer)
    # A pre-upgrade profile retains its own historical audience through relogin.
    del original["ownerOnly"]
    store._write({"qq":original})
    legacy = "social:" + hashlib.sha256(json.dumps(["qq","qq-main","22222"],separators=(",",":")).encode()).hexdigest()
    assert store._audience(store._account("qq"),"22222")==legacy
    store.put("qq",{"enabled":False,"expectedSelfId":"99999"})
    assert store._audience(store._account("qq"),"22222")!=legacy
    store.put("qq",{"expectedSelfId":"10001"})
    assert store._audience(store._account("qq"),"22222")==legacy
