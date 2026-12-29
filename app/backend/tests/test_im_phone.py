"""IM phone integration through the public snapshot with an isolated, shared ledger."""
import json

import pytest
from fastapi.testclient import TestClient

from app.contracts.im import IMIncoming
from app.core import db
from app.main import app
from app.services import delivery_ledger, im_accounts, im_identity, phone
from app.services.coordinator import Coordinator, runtime
from im_fixtures import (
    MOCK as SAMPLE, OWNER, client as client, connect, grant, host as host, ok, save,
)

SLOT = "im-app1"
PRIVATE = SAMPLE["host"]["private"]
GROUP = SAMPLE["host"]["incoming"]


@pytest.fixture
def visible(monkeypatch):
    core = Coordinator()
    core.schema()
    monkeypatch.setattr(phone, "runtime", core)
    monkeypatch.setattr(phone.mods, "integration_root", lambda _: None)
    account = json.loads(json.dumps(SAMPLE["social"]["accounts"][0]))
    account.update({k: PRIVATE[k] for k in ("pluginId", "appId", "tenantId", "selfId")})
    account["ownerPeerId"] = PRIVATE["senderId"]
    account["capabilities"] = SAMPLE["social"]["providers"][0]["capabilities"].copy()
    accounts = [account]
    monkeypatch.setattr(im_accounts.accounts, "phone_accounts", lambda: accounts)
    return accounts


def receive(number, event, *, status="completed", run=None):
    package = IMIncoming.model_validate(event | {"externalMessageId": f"message-{number}"})
    scope = im_identity.audience(package)
    row = delivery_ledger.record_incoming(
        package.source, package.accountId, package.externalMessageId, package.text, status=status,
        peer_id=package.peerId, sender_id=package.senderId, self_id=package.selfId,
        policy_revision=package.policyRevision, audience=scope, attachments=[], display_text=None,
        qq_metadata={}, event=package,
    )
    with db.tx() as conn:
        conn.execute("UPDATE inbox SET run_id=?,at=? WHERE seq=?",
                     (run or f"run-{number}", f"{number:06}-0", row["seq"]))
    return "chat_" + scope[3:]


def send(number, event, command, *, status="accepted", text="reply", index=0, code=None, **changes):
    route = IMIncoming.model_validate(event | {"externalMessageId": f"message-{number}"}).route()
    delivery = f"out:run-{number}:{index}"
    payload = delivery_ledger._command_payload("channels.send", {"route": route, "deliveryId": delivery})
    payload.update({
        "segment": {"text": text, "index": index, "presented": status == "accepted", "id": delivery},
    } | changes)
    proof = {k: payload[k] for k in ("pluginId", "accountId", "peerId", "deliveryId", "channelId")}
    proof.update(commandId=command, runId=f"run-{number}", activityEpoch=1, status=status)
    proof.update({"externalMessageId": "private-receipt"} if status == "accepted" else {"code": code})
    with db.tx() as conn:
        conn.execute("INSERT INTO outbox VALUES(?,?,1,?,?,?,?)", (
            command, f"run-{number}", status, json.dumps(payload), json.dumps(proof), f"{number:06}-1",
        ))


def test_mock_v1_projection_hides_raw_routes_and_preserves_thread_and_sender_scope(visible):
    private = receive(1, PRIVATE, status="queued")
    group = receive(2, GROUP)
    send(2, GROUP, "d1", text="看到一只猫。")
    history = phone.snapshot(group, app=SLOT)
    fixture = SAMPLE["phone"]
    assert history["apps"] == [fixture["apps"][0] | {"pending": 1, "policyRevision": 1}]
    assert history["policyRevision"] == 1
    assert history["accountKey"] == "app1" and history["pending"] == 1
    assert [(c["id"], c["kind"], c["preview"], c["pending"]) for c in history["conversations"]] == [
        (group, "group", "看到一只猫。", 0), (private, "private", "你好", 1)
    ]
    assert history["conversationName"] == history["conversations"][0]["name"] == "测试群"
    assert history["conversations"][0]["topic"] and "topic" not in history["conversations"][1]
    first, last = history["messages"]
    assert first["status"] == "received" and first["direction"] == "in" and first["text"] == GROUP["text"]
    assert first["speakerName"] == "••••" and first["speaker"].startswith("participant_")
    assert last["direction"] == "out" and last["text"] == "看到一只猫。" and last["status"] == "accepted"
    assert history["operations"] == fixture["operations"]
    assert not history["hasMore"] and history["nextBefore"] is None
    assert history["activity"] is history["lastActivity"] is history["draft"] is None
    public = json.dumps(history)
    for private_value in ("test-app", "t1", "bot1", "g1", "u1", "m1", "c1", "th1", "private-receipt",
                          "appId", "senderId", "tenantId", "selfId", "channelId", "pluginId", "externalMessageId"):
        assert f'"{private_value}"' not in public

    second = receive(3, GROUP | {"threadId": "other", "senderName": "Sora", "text": "new thread"})
    assert second != group
    assert phone.snapshot(second, app=SLOT)["messages"][0]["speakerName"] == "Sora"
    assert phone.snapshot(group, app=SLOT)["messages"] == history["messages"]
    assert phone.snapshot(private, app=SLOT)["messages"][0]["text"] == "你好"
    assert not phone.snapshot("dm9", app=SLOT)["messages"]


def test_account_and_route_collisions_are_rejected_before_paging_and_pending(visible):
    peer = receive(1, PRIVATE)
    send(1, PRIVATE, "mine")
    for number, change in enumerate((
        {"source": "qq"}, {"source": "other"}, {"accountId": "another"}, {"appId": "wrong"},
        {"selfId": "wrong"}, {"pluginId": "wrong"}, {"tenantId": "wrong"}, {"senderId": "other"},
        {"senderType": "bot"}, {"conversationKind": "group"}, {"peerId": "g1", "conversationKind": "group"},
    ), 2):
        receive(number, PRIVATE | change | {"text": "hidden"}, status="queued")
        if "senderType" not in change:
            send(1, PRIVATE, f"bad-{number}", text="hidden", **change)
    for number, key in enumerate(("externalMessageId", "channelId", "threadId", "peerId", "method")):
        send(1, PRIVATE, f"other-{number}", text="hidden", **{key: "other"})
    view = phone.snapshot(peer, app=SLOT)
    assert [c["id"] for c in view["conversations"]] == [peer]
    assert [m["text"] for m in view["messages"]] == ["你好", "reply"]
    assert [r["id"] for r in view["operations"]] == ["mine"]
    assert view["pending"] == 0
    assert "hidden" not in json.dumps(view)

    # A second registered provider works without a hard-coded platform branch.
    visible.append(visible[0] | {"accountId": "a2", "provider": "sample", "pluginId": "sample-im"})
    other = receive(20, PRIVATE | {"source": "sample", "accountId": "a2", "pluginId": "sample-im"}, status="queued")
    assert phone.snapshot(other, app="im-a2")["messages"][0]["text"] == "你好"
    assert phone.snapshot(other, app=SLOT)["messages"] == []
    assert phone.snapshot(peer, app="im-a2")["messages"] == []
    assert [a["pending"] for a in phone.snapshot()["apps"]] == [0, 1]


def test_only_currently_granted_members_are_visible_and_no_draft_leaks_into_qq(visible, monkeypatch):
    visible[0]["groupAllowlist"][0]["memberIds"].append("u2")
    group = receive(1, GROUP | {"senderId": "u2", "senderName": "Other", "text": "other"})
    receive(2, GROUP, status="processing")
    send(2, GROUP, "d1")
    runtime = phone.runtime
    activity = {"source": "feishu", "accountId": "app1", "runId": "run-2", "phase": "sending",
                "peerId": GROUP["peerId"], "tenantId": "never"}
    runtime.active = "run-2"
    runtime.activity = activity
    runtime.phone_draft = {"runId": "run-2", "segmentId": "out:run-2:1", "phase": "sending",
                           "text": "draft", "senderId": "never"}
    monkeypatch.setattr(runtime, "phone_activity", lambda: activity | {"eventId": "event"})
    page = phone.snapshot(group, app=SLOT)
    assert page["activity"]["peerId"] == page["lastActivity"]["peerId"] == group
    assert page["draft"]["text"] == "draft" and "never" not in json.dumps(page)
    assert not phone.snapshot(group, app="momo-qq")["draft"]
    assert not phone.snapshot(group, before=999, app=SLOT)["draft"]
    assert not phone.snapshot(None, app=SLOT)["draft"]

    visible[0]["policyRevision"] += 1
    visible[0]["groupAllowlist"][0]["memberIds"].remove("u1")
    page = phone.snapshot(group, app=SLOT)
    assert [m["text"] for m in page["messages"]] == ["other"]
    assert not page["operations"] and page["pending"] == 0
    assert page["activity"] is page["lastActivity"] is page["draft"] is None
    visible[0]["permissions"]["groups"] = False
    assert not phone.snapshot(group, app=SLOT)["conversations"]
    visible.clear()
    hidden = phone.snapshot(group, app=SLOT)
    assert not hidden["apps"] and not hidden["accountKey"] and not hidden["messages"]
    assert hidden["activity"] is hidden["lastActivity"] is hidden["draft"] is None


@pytest.mark.parametrize("change", [
    {"enabled": False}, {"configured": False}, {"status": "identity_mismatch"}, {"ownerPeerId": None},
    {"permissions": {"receive": False, "reply": False, "groups": False}},
])
def test_disabled_or_revoked_app_has_no_history(visible, change):
    peer = receive(1, PRIVATE, status="queued")
    visible[0].update(change)
    hidden = phone.snapshot(peer, app=SLOT)
    assert not hidden["messages"] and not hidden["conversations"] and not hidden["pending"]
    assert not any(row["enabled"] for row in hidden["apps"] if not visible[0]["enabled"])


def test_only_real_receipts_confirm_a_send_and_nonnative_content_remains_perceptible(visible):
    peer = receive(1, PRIVATE | {"contentType": "audio", "text": ""}, status="unsupported")
    assert phone.snapshot(peer, app=SLOT)["messages"][0]["status"] == "unsupported"
    receive(2, PRIVATE)
    send(2, PRIVATE, "first", index=0, text="first")
    send(2, PRIVATE, "second", index=1, text="second")
    for i, status in enumerate(("failed", "cancelled", "unsupported", "unknown", "closed_unknown", "pending"), 3):
        receive(i, PRIVATE)
        send(i, PRIVATE, status, status=status, code="OUTCOME_UNKNOWN" if status == "unknown" else "private-error")
    view = phone.snapshot(peer, app=SLOT)
    assert view["messages"][0]["contentType"] == "audio"
    assert [m["text"] for m in view["messages"] if m["status"] == "accepted"] == ["first", "second"]
    assert {r["status"] for r in view["operations"]} == {
        "accepted", "failed", "cancelled", "unsupported", "unknown", "closed_unknown", "pending"
    }
    assert "private-error" not in json.dumps(view)
    assert any(m.get("code") == "OUTCOME_UNKNOWN" for m in view["messages"])


def test_deep_incoming_pages_keep_replies_bound_and_do_not_repeat_history(visible):
    for i in range(73):
        event = PRIVATE | {"text": str(i), "externalMessageId": str(i)}
        peer = receive(i, event)
        send(i, event, f"d{i}", text=f"out{i}")
    older = None
    accumulated = []
    for _ in range(5):
        view = phone.snapshot(peer, before=older, app=SLOT)
        assert len(view["messages"]) <= 60
        accumulated[:0] = [row["text"] for row in view["messages"]]
        if not view["hasMore"]:
            break
        older = view["nextBefore"]
    assert not view["hasMore"]
    assert accumulated == [item for i in range(73) for item in (str(i), f"out{i}")]


def test_stale_history_and_retired_delivery_markers_do_not_count_as_accepted(visible):
    peer = receive(1, PRIVATE)
    send(1, PRIVATE, "qq-delivered", status="delivered", text="qq marker")
    send(1, PRIVATE, "unpresented", segment={"index": 1, "id": "fake", "text": "draft"})
    send(1, PRIVATE, "proof", text="old tenant")
    with db.tx() as conn:
        conn.execute("UPDATE outbox SET receipt=json_set(receipt,'$.tenantId','other') WHERE command_id='proof'")
    for key in ("commandId", "runId", "activityEpoch", "channelId", "peerId", "pluginId", "deliveryId",
                "status", "accountId", "externalMessageId"):
        send(1, PRIVATE, key, text="mismatched")
        with db.tx() as conn:
            conn.execute("UPDATE outbox SET receipt=json_set(receipt,?,' ') WHERE command_id=?", ("$." + key, key))
    assert [m["text"] for m in phone.snapshot(peer, app=SLOT)["messages"]] == ["你好"]

    with db.tx() as conn:
        conn.execute("UPDATE inbox SET im_event=json_set(im_event,'$.threadId','tampered')")
    view = phone.snapshot(peer, app=SLOT)
    assert not view["conversations"] and not view["messages"] and not view["operations"]


def test_pending_inactive_and_restarting_turns_are_counted_only_for_visible_bindings(visible):
    for number, status in enumerate(("held_restart", "held_unknown", "held_paused", "processing", "queued")):
        peer = receive(number, PRIVATE, status=status)
    receive(11, PRIVATE | {"senderId": "other"}, status="held_restart")
    view = phone.snapshot(peer, app=SLOT)
    assert view["pending"] == view["conversations"][0]["pending"] == view["apps"][0]["pending"] == 5
    assert [m["status"] for m in view["messages"]] == ["received"] * 5


def test_revoke_during_read_discards_every_part_of_the_previous_binding(visible, monkeypatch):
    peer = receive(1, PRIVATE, status="queued")
    send(1, PRIVATE, "out")
    original = phone.im_phone.read

    def revoke(*args):
        result = original(*args)
        visible.clear()
        return result

    monkeypatch.setattr(phone.im_phone, "read", revoke)
    snapshot = phone.snapshot(peer, app=SLOT)
    assert not snapshot["accountKey"] and not snapshot["pending"]
    assert all(not snapshot[key] for key in ("apps", "messages", "operations", "conversations", "draft", "activity"))


def test_history_is_read_by_topic_and_page_without_walking_the_whole_ledger(visible):
    peer = receive(1, PRIVATE)

    def row(i):
        event = IMIncoming.model_validate(PRIVATE | {"externalMessageId": str(i), "text": str(i)})
        return (f"in-{i}", im_identity.message_key(event), str(i), event.text, f"run-{i}", f"{i:06}-0",
                im_identity.audience(event), event.model_dump_json(exclude={"text"}, exclude_none=True))

    with db.tx() as conn:
        conn.executemany("""
            INSERT INTO inbox(id,source,account_id,external_id,raw_external_id,text,status,run_id,at,
                              peer_id,sender_id,self_id,audience,policy_revision,im_event)
            VALUES(?,'feishu','app1',?,?,?,'completed',?,?,'dm9','u1','bot1',?,'1',?)
        """, (row(i) for i in range(2, 4002)))
    # Independent of machine speed. A full read would exceed this budget.
    conn = db.conn()
    conn.set_progress_handler(lambda: 1, 30000)
    try:
        snapshot = phone.snapshot(peer, before=1500, app=SLOT)
    finally:
        conn.set_progress_handler(None, 0)
    assert snapshot["nextBefore"] == 1470 and snapshot["hasMore"]
    assert snapshot["conversations"][0]["preview"] == "4001"
    assert [m["text"] for m in snapshot["messages"]] == [str(i) for i in range(1470, 1500)]


def test_repeated_revocation_never_reuses_an_older_page_after_regrant(visible):
    # Both members share the same audience. Keep a permitted anchor in the new
    # view, so only the revision check can distinguish a stale in-flight page.
    allowed = visible[0]["groupAllowlist"][0]["memberIds"]
    allowed.append("u2")
    hidden = GROUP | {"senderId": "u2", "text": "granted later"}
    for number in range(1, 42):
        group = receive(number, hidden if number in {1, 40} else GROUP)
    origin = phone.snapshot(group, app=SLOT)
    cursor = origin["nextBefore"]
    assert cursor == 12 and origin["policyRevision"] == 1
    assert any(item["text"] == hidden["text"] for item in origin["messages"])
    private = receive(42, PRIVATE)
    assert not phone.snapshot(private, before=cursor, app=SLOT)["messages"]
    assert not phone.snapshot(group, before=42, app=SLOT)["messages"]
    for revision in range(2, 8):
        if revision % 2 == 0:
            allowed.remove("u2")
        else:
            allowed.append("u2")
        visible[0]["policyRevision"] = revision
        for before in (None, cursor):
            stale = phone.snapshot(group, app=SLOT, before=before, policy_revision=revision - 1)
            assert stale["accountKey"] == "app1" and stale["policyRevision"] == revision
            assert stale["apps"][0]["policyRevision"] == revision
            assert not stale["hasMore"] and not stale["nextBefore"]
            assert all(not stale[k] for k in ("messages", "operations", "conversations", "activity", "draft"))
        current = phone.snapshot(group, before=cursor, app=SLOT, policy_revision=revision)
        legacy = phone.snapshot(group, before=cursor, app=SLOT)
        assert current["messages"] == legacy["messages"]
        assert any(item["text"] == hidden["text"] for item in current["messages"]) is (revision % 2 == 1)
        assert bool(phone.snapshot(group, before=40, app=SLOT)["messages"]) is (revision % 2 == 1)


def test_public_phone_api_refuses_a_cursor_from_an_earlier_policy(visible):
    api = TestClient(app)
    for number in range(32):
        peer = receive(number, PRIVATE)
    query = {"app": SLOT, "peer": peer}
    head = api.get("/api/phone", params=query).json()
    assert head["accountKey"] == "app1" and head["policyRevision"] == head["apps"][0]["policyRevision"] == 1
    before = head["nextBefore"]
    assert before and head["hasMore"]
    earlier = api.get("/api/phone", params=query | {"before": before, "policyRevision": 1}).json()
    assert len(earlier["messages"]) == 2
    visible[0]["policyRevision"] = 2
    stale = api.get("/api/phone", params=query | {"before": before, "policyRevision": 1}).json()
    assert stale["policyRevision"] == 2 and not stale["messages"] and not stale["hasMore"]
    visible[0]["ownerPeerId"] = "other"
    denied = api.get("/api/phone", params=query | {"before": before}).json()
    assert not denied["messages"] and not denied["conversations"]
    api.close()


def test_ambiguous_imported_run_cannot_move_a_reply_between_visible_chats(visible):
    direct = receive(1, PRIVATE)
    group = receive(2, GROUP, run="run-1")
    send(1, PRIVATE, "private", text="only for the private chat")
    view = phone.snapshot(direct, app=SLOT)
    assert [m["text"] for m in view["messages"]] == ["你好", "only for the private chat"]
    assert next(c["preview"] for c in view["conversations"] if c["id"] == group) == GROUP["text"]
    assert "only for the private chat" not in json.dumps(phone.snapshot(group, app=SLOT)["messages"])


def test_transient_status_and_retry_do_not_swap_delivery_and_command_ids(visible):
    peer = receive(1, PRIVATE, status="processing")
    send(1, PRIVATE, "dispatch-1", status="started", deliveryId="out:run-1:0")
    runtime = phone.runtime
    runtime.active = "run-1"
    runtime.activity = {"runId": "run-1", "source": "feishu", "accountId": "app1"}
    runtime.set_phone_draft("run-1", 0, "reply", "sending")
    view = phone.snapshot(peer, app=SLOT)
    assert view["messages"][-1]["status"] == "pending"
    assert view["messages"][-1]["id"] == view["draft"]["segmentId"] == "out:run-1:0"
    assert view["operations"] == [{"id": "dispatch-1", "status": "pending", "action": "reply"}]
    with db.tx() as conn:
        conn.execute("""UPDATE outbox SET status='accepted',
            receipt=json_set(json_remove(receipt,'$.code'),'$.status','accepted','$.externalMessageId','ignored'),
            payload=json_set(payload,'$.segment.presented',json('true'))""")
    accepted = phone.snapshot(peer, app=SLOT)
    assert accepted["messages"][-1]["id"] == view["messages"][-1]["id"]
    assert accepted["messages"][-1]["status"] == "accepted"
    assert len(accepted["messages"]) == 2


def test_account_service_and_phone_share_policy_even_after_reconnection(client, host):
    account = connect(client, grant(client, save(client), ownerPeerId=OWNER))
    binding = host.connects[-1]["binding"]
    data = PRIVATE | binding | {"senderId": OWNER, "peerId": "private-chat-key", "senderName": "Sky"}
    assert runtime.im.record(data, lambda: True) == "committed"
    assert runtime.im.record(data, lambda: True) == "duplicate"
    tile, = ok(client.get("/api/phone"))["apps"]
    assert tile["accountId"] == account["accountId"] and tile["policyRevision"] == account["policyRevision"]
    listing = ok(client.get("/api/phone", params={"app": tile["id"]}))
    entry, = listing["conversations"]
    assert entry["name"] == "Sky" and entry["pending"] == 1
    params = {"app": tile["id"], "peer": entry["id"], "policyRevision": tile["policyRevision"]}
    view = ok(client.get("/api/phone", params=params))
    assert [m["text"] for m in view["messages"]] == ["你好"]
    assert "private-chat-key" not in json.dumps(view)
    revoked = grant(client, account, ownerPeerId=None)
    assert not ok(client.get("/api/phone", params=params))["messages"]
    active = connect(client, grant(client, revoked, ownerPeerId=OWNER))
    assert active["policyRevision"] > account["policyRevision"]
    fresh = host.connects[-1]["binding"]
    assert fresh["accountId"] == binding["accountId"] and fresh["channelId"] != binding["channelId"]
    # A new binding can replay an old event but must not duplicate its row.
    assert runtime.im.record(data | fresh, lambda: True) == "duplicate"
    assert runtime.im.record(data | fresh | {"externalMessageId": "second", "text": "再见"}, lambda: True) == "committed"
    assert not ok(client.get("/api/phone", params=params))["messages"]
    after = ok(client.get("/api/phone", params=params | {"policyRevision": active["policyRevision"]}))
    assert after["messages"][:1] == view["messages"]
    assert [item["text"] for item in after["messages"]] == ["你好", "再见"]
    changed = grant(client, active, ownerPeerId="different-owner")
    read = ok(client.get("/api/phone", params=params | {"policyRevision": changed["policyRevision"]}))
    assert not read["messages"] and not read["conversations"] and not read["pending"]


def test_tile_numbers_survive_disconnected_slots_restart_and_unrelated_provider(client, host):
    from im_fixtures import BOT, FORM, OFFLINE, ROOT, SELF, select

    slots = []
    for number in (1, 2, 3):
        row = save(client, FORM | {"appId": f"example-app-{number}-same"})
        slots.append(connect(client, grant(client, row, ownerPeerId=OWNER)))
    assert [s["slotNumber"] for s in slots] == [1, 2, 3]
    local = save(client, {"selfId": SELF, "policyRevision": 0}, OFFLINE)
    assert local["slotNumber"] == 1
    first = ok(client.post(BOT + "/disconnect", json=select(slots[0])))
    db.reset()

    def check():
        public = {row["accountId"]: row for row in ok(client.get(ROOT))["accounts"] if row["provider"] == "feishu"}
        tiles = ok(client.get("/api/phone"))["apps"]
        assert [tile["slotNumber"] for tile in tiles] == [2, 3]
        for tile in tiles:
            row = public[tile["accountId"]]
            assert (tile["slotNumber"], tile["accountLabel"]) == (row["slotNumber"], row["accountLabel"])
            assert "example-app" not in json.dumps(tile) and "tenantId" not in tile
            assert tile["accountLabel"].startswith("••")

    check()
    ok(client.post(BOT + "/credentials", json=select(first) | {"clear": True}))
    check()


def test_two_threads_with_identical_suffixes_remain_distinct_when_new_activity_moves_them(visible):
    threads = ("first-hidden-987", "second-hidden-987", "x", "y")
    keys = [receive(i + 1, GROUP | {"threadId": topic}) for i, topic in enumerate(threads)]
    def labels():
        conversations = phone.snapshot(app=SLOT)["conversations"]
        return {row["id"]: row["topic"] for row in conversations}
    initial = labels()
    assert len(set(initial.values())) == 4
    assert all(value.startswith("••") and len(value) <= 12 for value in initial.values())
    receive(10, GROUP | {"threadId": threads[0], "text": "on top"})
    assert labels() == initial
    for key in keys:
        snapshot = phone.snapshot(key, app=SLOT)
        assert next(row["topic"] for row in snapshot["conversations"] if row["id"] == key) == initial[key]
        assert not any(topic in json.dumps(snapshot) for topic in threads[:2])


@pytest.mark.parametrize("kind", ["image", "audio", "video", "file", "sticker", "future-proprietary"])
def test_only_non_text_previews_carry_a_type(visible, kind):
    receive(1, PRIVATE | {"contentType": kind, "text": ""}, status="unsupported")
    preview, = phone.snapshot(app=SLOT)["conversations"]
    assert preview["preview"] == "" and preview["previewContentType"] == kind
    receive(2, PRIVATE | {"contentType": "text", "text": f"[{kind}]"})
    literal, = phone.snapshot(app=SLOT)["conversations"]
    assert literal["preview"] == f"[{kind}]" and "previewContentType" not in literal
