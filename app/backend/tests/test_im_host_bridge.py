"""Offline IM end to end. Real signed package, stdio host, SDK, Pi and coordinator.

Only the platform edge and the model are synthetic. The adapter has no
network dependency. All fixtures and the disposable signing key are local.
"""
import base64
from contextlib import closing
import json
from pathlib import Path
import shutil
import threading
import time

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi.testclient import TestClient
import pytest

from app.api import social as social_api
from app.core import db, state
from app.core.plugin_host import PluginHost
from app.main import app
from app.services import (
    activity_lifecycle, channel_processing, coordinator, im_identity, intro, llm, mod_bundle,
    mods, phone, pi_transport,
)
from im_fixtures import BOT, GROUP, MOCK, OWNER, SECRET, SELF, connect, grant, ok, save, select
from test_mods import package
from test_qq_actions_integration import full_chain, native_qq_environment, qq_package, sdk_private_text

ROOT = Path(__file__).resolve().parents[2]
IDENT = "momo.feishu"

# The real SDK in plugin-host binds and verifies every event. The fixture
# implements only its public adapter interface and records transport results.
ENTRY = r"""
import { appendFileSync, readFileSync } from 'node:fs';
const config = JSON.parse(readFileSync(CONFIG_FILE, 'utf8'));
const trace = (kind, value) => appendFileSync(config.log, JSON.stringify([kind, value]) + '\n');
export function probeIdentity({ credential }) {
  if (credential !== config.credential) throw Error('AUTH_FAILED');
  trace('probe', true);
  return {actualSelfId: config.self};
}
export const imAdapter = {
  descriptor: config.descriptor,
  create({binding, credential, receive}) {
    if (credential !== config.credential || binding.selfId !== config.self) throw Error('AUTH_FAILED');
    const channel = binding.channelId;
    trace('create', channel);
    return {
      connect() { trace('connect', channel); },
      grant() {
        trace('grant', channel);
        const batch = config.batches.shift() ?? [];
        // Readiness is published after grant returns. Never enqueue on create.
        setImmediate(async () => {
          for (const event of batch) {
            try { trace('ack', (await receive(event)).status); }
            catch (error) { trace('ack', error.code ?? 'UNEXPECTED'); }
          }
        });
      },
      health: () => ({status: 'connected', actualSelfId: config.self}),
      send({route, text, deliveryId, beforeDispatch}) {
        beforeDispatch();
        trace('send', {route, text, deliveryId});
        return {status: 'accepted', externalMessageId: 'provider-' + deliveryId};
      },
      stop() { trace('stop', channel); },
      close() { trace('close', channel); },
    };
  },
};
"""


def inbound(kind, **change):
    frame = MOCK["host"][kind]
    # The adapter does not select the account, channel, or grant.
    return {key: value for key, value in frame.items() if key not in MOCK["host"]["binding"]} | change


class Bridge:
    def __init__(self, core, client, root):
        self.core, self.client, self.root = core, client, root
        # Model the external endpoint outside the disposable user profile.
        self.endpoint = root / "mod-data" / "fixture"
        self.endpoint.mkdir(parents=True)
        self.log = self.endpoint / "adapter.jsonl"
        self.log.touch()
        self.prompts = []

    def records(self, kind):
        # Read complete JSON lines while the child may be appending the next one.
        complete = self.log.read_bytes().split(b"\n")[:-1]
        return [value for key, value in map(json.loads, complete) if key == kind]

    def install(self, signer, *batches):
        registration = mod_bundle.INTEGRATIONS[IDENT]
        descriptor = registration["im"] | {"modId": IDENT}
        config = self.endpoint / "adapter.json"
        config.write_text(json.dumps({
            "log": str(self.log), "descriptor": descriptor, "credential": SECRET, "self": SELF, "batches": batches,
        }), encoding="utf-8")
        entry = ENTRY.replace("CONFIG_FILE", json.dumps(str(config))).encode()
        archive = package(ident=IDENT, files={registration["entry"]: entry}, key=signer, im=descriptor, momoApi="^1.1.0")
        assert not mods.install(archive)["enabled"]
        mods.set_enabled(IDENT, True)
        assert mods.integration_root(IDENT).is_relative_to(self.root)
        assert not self.records("probe")
        return archive.getvalue()

    def configure(self):
        account = save(self.client)
        assert self.records("probe") == [True] and not self.records("create")
        allowed = grant(self.client, account, ownerPeerId=OWNER, permissions={"groups": True}, groupAllowlist=[GROUP])
        return connect(self.client, allowed)

    def wait(self, condition):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(.025)
        states = db.query("SELECT source,status,failure_code FROM inbox ORDER BY seq")
        pytest.fail(f"bridge timeout: inbox {[tuple(row) for row in states]}, "
                    f"ACKs {self.records('ack')}, sends {len(self.records('send'))}, model calls {len(self.prompts)}")

    def model(self, cfg, messages, **kwargs):
        self.prompts.append(messages[-1]["content"])
        yield {"type": "text", "delta": "<analysis>internal</analysis>你好呀。<momo-break/>听到了。"}


@pytest.fixture
def signer(monkeypatch):
    monkeypatch.setattr(activity_lifecycle, "_controllers", {})
    monkeypatch.setattr(intro, "restricted", lambda: False)
    monkeypatch.setattr(mod_bundle, "current_platform", lambda: "darwin-arm64")
    key = Ed25519PrivateKey.generate()
    monkeypatch.setattr(mod_bundle, "PUBLIC_KEY", base64.b64encode(key.public_key().public_bytes_raw()).decode())
    return key


@pytest.fixture
def bridge(tmp_path, monkeypatch, signer):
    assert state.DATA_DIR == tmp_path
    node = shutil.which("node")
    assert node, "the real IM host requires Node"
    monkeypatch.setenv("MOMO_NODE", node)
    monkeypatch.setenv("MOMO_PLUGIN_HOST", str(ROOT / "plugin-host/src/index.mjs"))
    monkeypatch.setenv("MOMO_HARNESS_ENTRY", str(ROOT / "harness/dist/cli.mjs"))
    for key in ("MOMO_QQ_RUNTIME_CONFIG", "MOMO_DESKTOP_TOKEN", "MOMO_TEST_VIRTUAL", "NODE_OPTIONS"):
        monkeypatch.delenv(key, raising=False)
    core = coordinator.Coordinator()
    for module in (coordinator, social_api, phone):
        monkeypatch.setattr(module, "runtime", core)
    with closing(TestClient(app)) as client:
        transport = Bridge(core, client, tmp_path)
        monkeypatch.setattr(llm, "chat_stream", transport.model)
        core.start(channel_processing.process_channel)
        try:
            assert isinstance(core.host, PluginHost) and core.host.process.poll() is None and core.host.channel is None
            yield transport, signer
        finally:
            core.close()
            pi_transport.shutdown()
            assert core.host.process.poll() == 0 and not core.worker_thread.is_alive()


def inbox():
    return db.query("SELECT * FROM inbox ORDER BY seq")


def test_same_signed_upload_leaves_the_live_channel_and_private_grant_untouched(bridge):
    transport, signer = bridge
    payload = transport.install(signer, [])
    transport.core.enter("local")
    slot = transport.configure()

    def snapshot():
        items = ok(transport.client.get("/api/social/accounts"))["accounts"]
        return next(a for a in items if a.get("accountId") == slot["accountId"])

    transport.wait(lambda: snapshot()["status"] == "connected")
    before = snapshot()
    assert before["hasCredential"] and before["groupAllowlist"] and before["ownerPeerIdHint"]
    uploaded = transport.client.post("/api/mods", files={"file": ("again.momomod", payload)})
    assert uploaded.status_code == 200 and uploaded.json()["enabled"]
    assert snapshot() == before
    assert len(transport.records("create")) == 1
    assert not transport.records("stop") and not transport.records("close")


def test_signed_adapter_replies_only_to_approved_routes_then_disconnects(bridge):
    transport, signer = bridge
    core, client = transport.core, transport.client
    dm = inbound("private", senderId=OWNER)
    group = inbound("incoming")
    transport.install(signer, [
        dm, dm, group, group,
        dm | {"senderId": "other"}, group | {"directMention": False},
        dm | {"senderType": "bot"}, group | {"senderId": "outside"},
        dm | {"tenantId": "wrong"}, dm | {"externalMessageId": "file", "contentType": "file", "text": ""},
    ])
    lease = core.enter("local")
    account = transport.configure()
    transport.wait(lambda: len(transport.records("ack")) == 10 and len(inbox()) == 3
                   and all(row["status"] not in ("queued", "processing") for row in inbox()))
    assert transport.records("ack") == [
        "committed", "duplicate", "committed", "duplicate", "ignored", "ignored", "ignored", "ignored",
        "IDENTITY_MISMATCH", "committed",
    ]
    rows = inbox()
    assert [row["status"] for row in rows] == ["completed", "completed", "unsupported"]
    sent = transport.records("send")
    assert len(transport.prompts) == 2 and len(sent) == 4
    assert [entry["text"] for entry in sent] == ["你好呀。", "听到了。"] * 2
    assert len({entry["deliveryId"] for entry in sent}) == 4
    assert len(db.query("SELECT * FROM outbox WHERE status='accepted'")) == 4
    assert len(db.query("SELECT * FROM command_receipts")) == 4
    for index, row in enumerate(rows[:2]):
        event = im_identity.stored_event(row)
        assert all(entry["route"] == event.route() for entry in sent[index*2:index*2+2])
        assert event.peerId == ("dm9" if index == 0 else "g1")
        assert event.threadId == (None if index == 0 else "th1")
        page = ok(client.get("/api/phone", params={
            "app": "im-" + account["accountId"], "peer": "chat_" + row["audience"][3:],
            "policyRevision": account["policyRevision"],
        }))
        assert [m["status"] for m in page["messages"]] == (
            ["received", "accepted", "accepted"] + (["unsupported"] if index == 0 else []))
        assert "internal" not in json.dumps(page)
    assert SECRET not in str(transport.prompts)
    assert len(ok(client.get(BOT + "/records", params={"accountId": account["accountId"]}))["records"]) == 4

    stopped = ok(client.post(BOT + "/disconnect", json=select(account)))
    assert not stopped["enabled"] and transport.records("close") == transport.records("create")
    assert not ok(client.get("/api/phone"))["apps"]
    core.leave("local", lease["leaseId"])


def test_inactive_message_restores_its_exact_route_at_boot_once(bridge):
    transport, signer = bridge
    transport.install(signer, [inbound("incoming")])
    transport.configure()
    transport.wait(lambda: transport.records("ack") == ["committed"])
    saved, = inbox()
    assert saved["status"] == "held_inactive" and not transport.prompts and not transport.records("send")
    lease = transport.core.enter("local")
    transport.wait(lambda: inbox()[0]["status"] not in {"processing", "held_inactive", "queued", "held_restart"})
    assert inbox()[0]["status"] == "completed"
    assert len(transport.prompts) == 1
    sent = transport.records("send")
    assert len(sent) == 2 and all(item["route"] == im_identity.stored_event(saved).route() for item in sent)
    transport.core.leave("local", lease["leaseId"])
    assert len(transport.records("grant")) == 2 and len(transport.records("stop")) >= 2


def test_host_restart_rebinds_unclaimed_dm_even_when_platform_replays_it(bridge):
    transport, signer = bridge
    core = transport.core
    transport.install(signer, [inbound("private", senderId=OWNER)])
    transport.configure()
    transport.wait(lambda: transport.records("ack") == ["committed"])
    original, = inbox()
    original_channel = im_identity.stored_event(original).channelId
    old = core.host
    core.close()
    assert old.process.poll() == 0 and not core.worker_thread.is_alive()
    db.reset()

    # The new stdio process has no reply routes. The provider may redeliver an
    # old event but the duplicate ACK alone cannot grant it a destination.
    core.start(channel_processing.process_channel)
    assert core.host is not old and core.host.host_instance != old.host_instance
    transport.wait(lambda: transport.records("ack") == ["committed", "duplicate"])
    resumed, = inbox()
    rebound = im_identity.stored_event(resumed)
    assert rebound.channelId != original_channel and resumed["id"] == original["id"]
    assert not transport.prompts and not transport.records("send")
    lease = core.enter("local")
    transport.wait(lambda: inbox()[0]["status"] == "completed")
    sent = transport.records("send")
    assert len(sent) == 2 and len(transport.prompts) == 1
    assert all(item["route"] == rebound.route() for item in sent)
    core.leave("local", lease["leaseId"])


def test_revoking_group_during_inference_discards_draft_and_preserves_private_route(bridge, monkeypatch):
    transport, signer = bridge
    core, client = transport.core, transport.client
    processing, release = threading.Event(), threading.Event()

    def block_first_turn(*args, **kwargs):
        if not processing.is_set():
            processing.set()
            assert release.wait(timeout=10)
            yield {"type": "text", "delta": "old grant"}
        else:
            yield from transport.model(*args, **kwargs)

    monkeypatch.setattr(llm, "chat_stream", block_first_turn)
    group, dm = inbound("incoming"), inbound("private", senderId=OWNER)
    transport.install(signer, [group], [group, dm])
    lease = core.enter("local")
    try:
        account = transport.configure()
        assert processing.wait(timeout=10)
        updated = grant(client, account, permissions={"groups": False}, groupAllowlist=[])
        assert updated["enabled"] and updated["policyRevision"] > account["policyRevision"]
        transport.wait(lambda: transport.records("ack") == ["committed", "ignored", "committed"])
        assert not transport.records("send")
    finally:
        release.set()
    transport.wait(lambda: len(inbox()) == 2 and inbox()[1]["status"] == "completed")
    retired, current = inbox()
    assert retired["status"] == "held_scope"
    assert not db.query("SELECT 1 FROM outbox WHERE run_id=?", (retired["run_id"],))
    sent = transport.records("send")
    assert len(sent) == 2 and all(item["route"] == im_identity.stored_event(current).route() for item in sent)
    page = ok(client.get("/api/phone", params={
        "app": "im-" + account["accountId"], "peer": "chat_" + retired["audience"][3:],
    }))
    assert not page["messages"] and not page["draft"] and not page["pending"]
    assert [c["kind"] for c in page["conversations"]] == ["private"]
    core.leave("local", lease["leaseId"])


def test_lost_ack_after_durable_ingress_replies_once_to_original_author(bridge, monkeypatch):
    transport, signer = bridge
    core = transport.core
    original = inbound("incoming")
    replay = original | {"senderId": "u2", "text": "changed body"}
    transport.install(signer, [original, replay])
    lease = core.enter("local")
    request = core.host.request
    dropped = threading.Event()

    def lose_first_ack(method, params=None, **kwargs):
        if method == "channels.ack" and not dropped.is_set():
            assert params["status"] == "committed"
            dropped.set()
            raise coordinator.HostError("simulated ACK loss")
        return request(method, params, **kwargs)

    monkeypatch.setattr(core.host, "request", lose_first_ack)
    allowed = grant(transport.client, save(transport.client), permissions={"groups": True},
                    groupAllowlist=[GROUP | {"memberIds": ["u1", "u2"]}])
    connect(transport.client, allowed)
    transport.wait(lambda: dropped.is_set() and len(transport.records("ack")) == 2)
    transport.wait(lambda: inbox()[0]["status"] not in ("queued", "processing"))
    assert transport.records("ack") == ["duplicate", "duplicate"]
    row, = inbox()
    assert row["status"] == "completed" and row["text"] == original["text"]
    assert len(transport.prompts) == 1 and "changed body" not in str(transport.prompts)
    sent = transport.records("send")
    assert len(sent) == 2 and all(item["route"]["senderId"] == original["senderId"] for item in sent)
    core.leave("local", lease["leaseId"])


def test_expired_ack_cannot_claim_a_changed_sender_on_the_next_native_attempt(bridge, monkeypatch):
    """Real IPC timeout. The transport makes the second delivery after the first expires."""
    transport, signer = bridge
    core = transport.core
    original = inbound("incoming")
    second = original | {"senderId": "u2", "text": "untrusted retry"}
    transport.install(signer, [original, second])
    pending, observed = threading.Event(), threading.Event()
    attempts, late = {}, []
    request, notify = core.host.request, core.event

    def event(name, data, **kwargs):
        if name == "inbox":
            attempts[data["senderId"]] = data["inboxId"]
            if data["senderId"] == "u2":
                pending.set()
        return notify(name, data, **kwargs)

    def delay_ack(method, params=None, **kwargs):
        if method == "channels.ack" and params["status"] == "committed":
            if pending.wait(timeout=6):
                late.append(request(method, params, **kwargs))
            observed.set()
            return late[0] if late else None
        return request(method, params, **kwargs)

    monkeypatch.setattr(core, "event", event)
    monkeypatch.setattr(core.host, "request", delay_ack)
    allowed = grant(transport.client, save(transport.client), permissions={"groups": True},
                    groupAllowlist=[GROUP | {"memberIds": ["u1", "u2"]}])
    connect(transport.client, allowed)
    assert observed.wait(timeout=9)
    transport.wait(lambda: len(transport.records("ack")) == 2)
    assert attempts["u1"] != attempts["u2"]
    assert late == [{"acknowledged": False}]
    assert transport.records("ack") == ["ACK_TIMEOUT", "duplicate"]
    assert not transport.prompts
    lease = core.enter("local")
    transport.wait(lambda: inbox()[0]["status"] == "completed")
    saved, = inbox()
    assert saved["sender_id"] == "u1" and saved["text"] == original["text"]
    assert len(transport.prompts) == 1 and second["text"] not in str(transport.prompts)
    assert [item["route"]["senderId"] for item in transport.records("send")] == ["u1", "u1"]
    core.leave("local", lease["leaseId"])


def test_storage_backpressure_does_not_strand_the_next_native_attempt(bridge, monkeypatch):
    from app.services.channel_ingress import InboxFull

    transport, signer = bridge
    core = transport.core
    dm = inbound("private", senderId=OWNER)
    transport.install(signer, [dm, dm | {"externalMessageId": "after-pressure"}])
    record = core.im.record
    rejected = []

    def transient(data, current):
        if data["externalMessageId"] == dm["externalMessageId"]:
            rejected.append(data["inboxId"])
            raise InboxFull()
        return record(data, current)

    monkeypatch.setattr(core.im, "record", transient)
    transport.configure()
    transport.wait(lambda: len(transport.records("ack")) == 2)
    assert len(rejected) >= 2 and len(set(rejected)) == 1
    assert transport.records("ack") == ["ACK_TIMEOUT", "committed"]
    received, = inbox()
    assert received["raw_external_id"] == "after-pressure"
    assert not transport.prompts and not transport.records("send")


def test_maintenance_retires_restored_work_and_accepts_only_fresh_events(bridge):
    """Rotating the profile must not leave a ghost socket or enable an old send."""
    from app.services import archive

    transport, signer = bridge
    core = transport.core
    original = inbound("private", senderId=OWNER)
    transport.install(signer, [original], [original, original | {"externalMessageId": "after", "text": "hi again"}])
    slot = transport.configure()
    transport.wait(lambda: transport.records("ack") == ["committed"])
    before, = inbox()
    prior = im_identity.stored_event(before)
    portable = archive.export_data()
    exported = archive.validate(portable)
    for name, payload in exported.items():
        assert not any(marker in name for marker in ("credential", "im-v1", "adapter.json"))
        assert SECRET.encode() not in payload and b"credentialRef" not in payload
    assert not transport.records("send")
    with core.maintenance():
        archive.import_data(portable)
    assert not core.owner and core.mode == "paused"
    assert not transport.records("send") and not transport.prompts
    assert core.host.request("status")["paused"]
    assert transport.records("close") == [prior.channelId]
    lease = core.enter("fresh-local")
    transport.wait(lambda: len(inbox()) == 2 and inbox()[-1]["status"] == "completed")
    first, second = inbox()
    assert first["status"] == "interrupted" and second["raw_external_id"] == "after"
    assert first["run_id"] == before["run_id"]
    current = im_identity.stored_event(second)
    assert current.channelId != prior.channelId
    assert current.accountId == slot["accountId"] == prior.accountId
    assert transport.records("ack") == ["committed", "duplicate", "committed"]
    assert len(transport.prompts) == 1
    assert [item["route"] for item in transport.records("send")] == [current.route()] * 2
    core.leave("fresh-local", lease["leaseId"])


def test_qq_and_bot_share_the_host_without_sharing_their_ack_or_reply(
    qq_package, tmp_path, request, monkeypatch, signer,
):
    """Block bot inference until QQ has committed a colliding ID on the same stdio pipe."""
    monkeypatch.setenv("QQ_FIXTURE_INCOMING", "1")
    integration = mods.integration_root
    core, trace = request.getfixturevalue("full_chain")
    # The QQ-only fixture supplies an installed root for every lookup. Resolve
    # the separately signed bot package through the real inventory.
    fixture_root = mods.integration_root
    monkeypatch.setattr(mods, "integration_root",
                        lambda key: fixture_root(key) if key == "momo.qq" else integration(key))
    monkeypatch.setattr(social_api, "runtime", core)
    monkeypatch.setattr(phone, "runtime", core)
    blocked, release = threading.Event(), threading.Event()
    prompts, sends, acknowledgements = [], [], set()
    original_request = core.host.request

    def observe(method, params=None, **kwargs):
        if method == "channels.send":
            sends.append((params["pluginId"], params["text"]))
        result = original_request(method, params, **kwargs)
        if method == "channels.ack":
            acknowledgements.add(params["pluginId"])
        return result

    def provider(_cfg, messages, tools=None, **kwargs):
        body = next(m["content"] for m in reversed(messages) if m["role"] == "user")
        prompts.append(body)
        if "bot input" in str(body):
            assert "QQ input" not in str(body)
            assert not any(t["function"]["name"].startswith("qq") for t in tools)
            blocked.set()
            assert release.wait(timeout=15)
            yield {"type": "text", "delta": "bot answer"}
        else:
            assert "QQ input" in str(body) and "bot input" not in str(body)
            yield {"type": "text", "delta": "QQ answer"}

    monkeypatch.setattr(llm, "chat_stream", provider)
    monkeypatch.setattr(core.host, "request", observe)
    with closing(TestClient(app)) as client:
        transport = Bridge(core, client, tmp_path)
        original = inbound("private", senderId=OWNER, externalMessageId="90056", text="bot input")
        transport.install(signer, [original, original])
        worker = threading.Thread(target=core._worker, args=(channel_processing.process_channel,), daemon=True)
        core.worker_thread = worker
        worker.start()
        try:
            slot = transport.configure()
            assert blocked.wait(timeout=8)
            sdk_private_text(tmp_path, "u_peer", "20002", "90056", "QQ input")
            transport.wait(lambda: acknowledgements == {"momo-qq", "momo-feishu"})
            assert not sends and len(prompts) == 1
            assert [r["source"] for r in inbox()] == ["feishu", "qq"]
            assert len({r["audience"] for r in inbox()}) == 2
            release.set()
            transport.wait(lambda: all(r["status"] == "completed" for r in inbox())
                           and len(transport.records("ack")) == 2)
            assert sends == [("momo-feishu", "bot answer"), ("momo-qq", "QQ answer")]
            assert len(prompts) == 2
            assert transport.records("ack") == ["committed", "duplicate"]
            client.post(BOT + "/disconnect", json=select(slot)).raise_for_status()
            assert core.host.request("channels.health", {"pluginId": "momo-qq"})["status"] == "connected"
            sdk_private_text(tmp_path, "u_peer", "20002", "90057", "QQ input again")
            transport.wait(lambda: len(inbox()) == 3 and inbox()[-1]["status"] == "completed")
            assert sends[-1] == ("momo-qq", "QQ answer") and len(prompts) == len(sends) == 3
            assert sum(json.loads(line)["method"] == "sendMsg" for line in trace.read_text().splitlines()) == 2
        finally:
            release.set()
            core.stop_inbox()
            worker.join(timeout=5)
            pi_transport.shutdown()
            assert not worker.is_alive()
