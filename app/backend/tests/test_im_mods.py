"""Signed IM package compatibility, using disposable signers and a synthetic Node transport."""
import base64
import json
from pathlib import Path
import queue
import shutil

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.core.plugin_host import PluginHost
from app.services import mod_bundle, mods
from app.services.coordinator import runtime
from test_mods import Host, package

HOST = Path(__file__).resolve().parents[2] / "plugin-host"
FEISHU = {"modId": "momo.feishu", **mod_bundle.INTEGRATIONS["momo.feishu"]["im"]}


@pytest.fixture
def signer(monkeypatch):
    key = Ed25519PrivateKey.generate()
    monkeypatch.setattr(mod_bundle, "PUBLIC_KEY", base64.b64encode(key.public_key().public_bytes_raw()).decode())
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    return key


def bot(signer, descriptor=FEISHU, **options):
    fields = {"ident": descriptor["modId"], "files": {"src/entry.mjs": b"export default 0"},
              "momoApi": "^1.1.0", "im": descriptor}
    return package(key=signer, **{**fields, **options})


@pytest.mark.parametrize("patch", [
    {"version": 2}, {"version": True}, {"version": 1.0}, {"modId": "momo.qq"},
    {"provider": "qq"}, {"pluginId": "momo-qq"}, {"kind": "personal"},
    {"capabilities": ["receive", "reply", "media"]}, {"capabilities": ["receive", "directMention", "reply"]},
    {"capabilities": ["receive", "reply", "reply"]}, {"capabilities": ["receive", {}]},
    {"settings": {"auth": "none", "fields": []}}, {"settings": {"auth": "appSecret", "fields": ["appSecret"]}},
    {"script": "side-effect"}, {"capabilities": ["receive"]},
])
def test_signed_identity_and_capability_limits_are_independent_of_the_signer(signer, patch):
    with pytest.raises(ValueError, match="IM"):
        mods.install(bot(signer, im={**FEISHU, **patch}))
    assert mods.installed_catalog() == {"mods": []}


@pytest.mark.parametrize("patch", [
    {"momoApi": "^1.0.0"}, {"im": None}, {"capabilities": ["qq"]}, {"settingsTools": []},
    {"entrypoints": {"darwin-arm64": "other.mjs"}, "files": {"other.mjs": b"0", "src/entry.mjs": b"1"}},
    {"platforms": ["darwin-arm64", "linux-x64"],
     "entrypoints": {"darwin-arm64": "src/entry.mjs", "linux-x64": "src/entry.mjs"}},
    {"platforms": ["darwin-arm64", "darwin-arm64"]},
])
def test_invalid_text_packages_never_execute(signer, monkeypatch, patch):
    host = Host()
    monkeypatch.setattr(runtime, "host", host)
    with pytest.raises(ValueError):
        mods.install(bot(signer, **patch))
    assert host.calls == [] and mods.im_providers() == []


def test_legacy_and_new_qq_and_independent_text_installations(signer, monkeypatch):
    host, withdrawn = Host(), []
    monkeypatch.setattr(runtime, "host", host)
    monkeypatch.setattr(runtime, "refresh_social_plugins", lambda: None)
    monkeypatch.setattr(mods, "_invalidate_qq", lambda: withdrawn.append("personal"))
    monkeypatch.setattr(mods, "_invalidate_im", withdrawn.append)
    key = "momo.qq"
    def qq(version):
        return package(ident=key, key=signer, version=version, files={"src/entry.mjs": b"fixture"})
    mods.install(qq("1.1.19"))
    mods.set_enabled(key, True)
    legacy, = host.calls
    assert "im" not in legacy["binding"]
    assert mods.im_providers() == []
    mods.install(bot(signer))
    assert mods.im_providers() == []
    mods.set_enabled("momo.feishu", True)
    assert mods.im_providers() == [{**FEISHU, "name": "Feishu"}]
    assert host.calls[-1]["binding"]["im"] == FEISHU
    mods.install(qq("1.2.0"))
    assert {p["provider"] for p in mods.im_providers()} == {"qq", "feishu"}
    assert withdrawn == ["personal"]
    mods.install(qq("1.1.19"))
    assert "im" not in host.calls[-1]["binding"]
    assert withdrawn == ["personal", "personal"]
    host.calls.clear()
    mods.install(bot(signer, version="1.0.1"))
    assert withdrawn[-1] == "momo.feishu"
    assert all(item["id"] == "momo.feishu" for item in host.calls)
    assert mods.integration_version(key) == (1, 1, 19)
    host.reject_stop = True
    with pytest.raises(mods.ModRuntimeError):
        mods.set_enabled("momo.feishu", False)
    assert withdrawn.count("momo.feishu") == 2
    assert mods.im_providers() == []
    host.reject_stop = False
    mods.uninstall("momo.feishu")
    assert mods.integration_version(key) == (1, 1, 19)


@pytest.mark.parametrize("change", ["hardlink", "symlink", "extra", "altered"])
def test_entry_inventory_revalidated_before_enable(tmp_path, signer, monkeypatch, change):
    host = Host()
    monkeypatch.setattr(runtime, "host", host)
    mods.install(bot(signer))
    root = mods._directory(mods._read("momo.feishu"))
    entry = root / "src/entry.mjs"
    if change == "hardlink":
        (tmp_path / "copy").hardlink_to(entry)
    elif change == "symlink":
        original = entry.rename(tmp_path / "original")
        entry.symlink_to(original)
    elif change == "extra":
        (root / "extra.mjs").write_text("unexpected")
    else:
        entry.write_bytes(b"altered")
    with pytest.raises(mods.ModRuntimeError):
        mods.set_enabled("momo.feishu", True)
    assert all(item["binding"] is None for item in host.calls)
    assert not mods.im_providers()


def test_registration_alone_can_enable_a_third_text_provider(tmp_path, monkeypatch, signer):
    """Copy only the core, add data, sign an independent ESM and use the real stdio pipe."""
    descriptor = {**FEISHU, "provider": "paper", "pluginId": "paper-chat", "modId": "example.paper",
                  "settings": {"auth": "none", "fields": ["ownerPeerId"]}}
    mod_id = descriptor["modId"]
    root = tmp_path / "standalone"
    (root / "src").mkdir(parents=True)
    shutil.copyfile(HOST / "src/index.mjs", root / "src/index.mjs")
    core = root / "src/core"
    shutil.copytree(HOST / "src/core", core)
    sdk = HOST / "node_modules/@momoyeyu/im-sdk/index.mjs"
    shutil.copyfile(sdk, core / "im-sdk.mjs")
    registry = core / "integrations.json"
    reviewed = {**mod_bundle.INTEGRATIONS["momo.feishu"], "name": "Paper",
                "im": {k: v for k, v in descriptor.items() if k != "modId"}}
    registry.write_text(json.dumps({**mod_bundle.INTEGRATIONS, mod_id: reviewed}), encoding="utf-8")
    monkeypatch.setitem(mod_bundle.INTEGRATIONS, mod_id, reviewed)
    monkeypatch.setitem(mod_bundle.OFFICIAL, mod_id, "im")
    monkeypatch.setenv("MOMO_PLUGIN_HOST", str(root / "src/index.mjs"))
    events = queue.Queue()
    host = PluginHost("core", lambda name, data: events.put((name, data)), lambda: 1)
    monkeypatch.setattr(runtime, "host", host)
    withdrawn = []
    monkeypatch.setattr(mods, "_invalidate_im", withdrawn.append)
    entry = b"""
    import { defineAdapter } from '../sdk.mjs';
    import descriptor from '../im.json' with {type:'json'};
    export const imAdapter = defineAdapter(descriptor, ({receive,signal}) => ({
      connect() {},
      grant() { setTimeout(() => { if (!signal.aborted) void receive({
        senderId:'u1', senderType:'user', conversationKind:'private', peerId:'dm9',
        externalMessageId:'m1', directMention:false, text:'hello'
      }); }, 10); },
      stop() {}, close() {}, health: () => ({status:'connected'}),
      async send({route,beforeDispatch}) {
        beforeDispatch();
        return {status:'accepted', externalMessageId:'reply-to-' + route.externalMessageId};
      },
    }));
    """
    files = {"src/entry.mjs": entry, "sdk.mjs": sdk.read_bytes(), "im.json": json.dumps(descriptor).encode()}
    host.start()
    try:
        mods.install(bot(signer, descriptor, files=files))
        assert mods.im_providers() == []
        mods.set_enabled(mod_id, True)
        assert mods.im_providers() == [{**descriptor, "name": "Paper"}]
        lane = dict(pluginId="paper-chat", accountId="a", channelId="c1")
        binding = dict(**lane, appId="app", source="paper", selfId="p1", tenantId="t1", policyRevision=1)
        policy = dict(permissions=dict(receive=True, reply=True, groups=False), ownerPeerId="u1")
        host.request("channels.connect", dict(binding=binding, policy=policy))
        while True:
            name, incoming = events.get(timeout=3)
            if name == "inbox":
                break
        assert incoming["text"] == "hello" and incoming["source"] == "paper"
        host.request("channels.ack", dict(**lane, inboxId=incoming["inboxId"], status="committed"))
        route = {k: v for k, v in incoming.items() if k not in {"inboxId", "text", "contentType", "senderType"}}
        params = dict(pluginId="paper-chat", accountId="a", peerId="dm9", selfId="p1", policyRevision=1,
                      route=route, deliveryId="d1", text="world", permit=host.permit("run"))
        result = host.request("channels.send", params)
        assert result["receipt"]["status"] == "accepted"
        assert result["receipt"]["externalMessageId"] == "reply-to-m1"
        mods.uninstall(mod_id)
        assert withdrawn == [mod_id] and mods.im_providers() == []
    finally:
        assert host.close()
