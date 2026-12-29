"""Exercise live coordinator callbacks, SQLite admission and ACKs on a fake host.

The scheduler stays dormant. No service, model or channel executor is started.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import json
import sqlite3
import threading

import pytest

from app.core import db, state
from app.core.plugin_host import HostError
from app.services import delivery_ledger
from app.services.coordinator import runtime
from im_fixtures import (
    BOT, FORM, GROUP, MOCK, OFFLINE, OWNER, RAW, SECOND, SELF, Host, by_id, channel, client as client,
    connect, credential_records, denied, grant, host as host, ok, save, select,
)


TIMEOUT = 5


def online(client, host, *, form=FORM, path=BOT, **changes):
    slot = save(client, form, path)
    account = connect(client, grant(client, slot, path, ownerPeerId=OWNER, **changes), path)
    binding = host.connects[-1]["binding"]
    assert account["accountId"] == binding["accountId"]
    return account, binding


def emit(host, binding, event_id, **changes):
    frame = {
        **MOCK["host"]["private"], **binding, "inboxId": event_id, "externalMessageId": event_id,
        "senderId": OWNER, **changes,
    }
    runtime.event("inbox", frame, origin_request=host.request)


def rows():
    return [dict(item) for item in db.query("SELECT * FROM inbox ORDER BY seq")]


def received(host):
    with host.reported:
        frames = list(host.acks)
    flattened = []
    for body in frames:
        field = "inboxIds" if "inboxIds" in body else "inboxId"
        assert set(body) == {"pluginId", "accountId", "channelId", "status", field}
        ids = body[field] if field == "inboxIds" else [body[field]]
        flattened += [(body["accountId"], body["channelId"], key, body["status"]) for key in ids]
    return flattened


def ack(binding, event_id, status="committed"):
    return binding["accountId"], binding["channelId"], event_id, status


def expect(host, *acks):
    with host.reported:
        assert host.reported.wait_for(lambda: len(received(host)) >= len(acks), TIMEOUT), received(host)
        assert received(host) == list(acks)


def drained():
    """Complete the actual writers before asserting that nothing was sent."""
    inbox = runtime.qq_inbox
    with inbox._condition:
        writers = list(inbox._running)
    for worker in writers:
        worker.join(timeout=TIMEOUT)
        assert not worker.is_alive()


def test_external_message_id_survives_an_ack_loss_and_changed_redelivery(client, host, monkeypatch):
    request = host.request
    first_ack = threading.Event()
    visible = []

    def drop_first(method, params, **kwargs):
        if method == "channels.ack" and not first_ack.is_set():
            # A second connection cannot see an uncommitted row.
            with closing(sqlite3.connect(state.DATA_DIR / "momo.db")) as reader:
                visible.extend(reader.execute("SELECT peer_id, sender_id, text FROM inbox").fetchall())
            first_ack.set()
            raise HostError(RAW)
        return request(method, params, **kwargs)

    monkeypatch.setattr(host, "request", drop_first)
    _, binding = online(client, host)
    emit(host, binding, "e1", text="original")
    assert first_ack.wait(TIMEOUT)
    assert visible == [("dm9", OWNER, "original")]
    emit(host, binding, "redelivery", externalMessageId="e1", text="changed in retry")
    emit(host, binding, "different-chat", externalMessageId="e1", peerId="dm10", text="second peer")
    expect(host, ack(binding, "redelivery", "duplicate"), ack(binding, "different-chat"))
    first, second = rows()
    assert first["text"] == "original" and first["raw_external_id"] == second["raw_external_id"] == "e1"
    assert first["audience"] != second["audience"]
    assert first["status"] == second["status"] == "held_inactive"
    assert not db.query("SELECT * FROM outbox")


def test_stale_or_spoofed_binding_cannot_write_or_starve_the_live_channel(client, host, monkeypatch):
    monkeypatch.setattr(runtime, "virtual_enabled", True)
    _, binding = online(client, host)
    other = Host()
    emit(other, binding, "wrong-host")
    for invalid in ({"accountId": "unknown"}, {"channelId": "old"}, {"source": "qq"},
                    {"source": "virtual"}, {"source": "unused"}, {"pluginId": "untrusted"}):
        emit(host, binding, "wrong-route", **invalid)
    expected = []
    for index, mismatch in enumerate((
        {"appId": "foreign"}, {"tenantId": "other"}, {"selfId": "unknown"},
        {"policyRevision": binding["policyRevision"] - 1}, {"senderId": "unknown"},
        {"senderType": "bot"}, {"text": ""}, {"directMention": "true"},
    )):
        key = f"invalid-{index}"
        emit(host, binding, key, **mismatch)
        expected.append(ack(binding, key, "ignored"))
    emit(host, binding, "authorized")
    expect(host, *expected, ack(binding, "authorized"))
    assert not other.acks
    row, = rows()
    assert row["source"] == "feishu" and row["raw_external_id"] == "authorized"


def test_only_allowed_members_with_native_mentions_are_recorded_per_thread(client, host):
    _, binding = online(client, host, groupAllowlist=[GROUP], permissions={"groups": True})
    member = {"conversationKind": "group", "peerId": "g1", "senderId": "u1", "directMention": True}
    emit(host, binding, "text", **(member | {"directMention": False, "text": "@bot hello"}))
    emit(host, binding, "outsider", **(member | {"senderId": OWNER}))
    emit(host, binding, "dm", senderId="u1")
    emit(host, binding, "one", **member, externalMessageId="same", threadId="topic-1")
    emit(host, binding, "two", **member, externalMessageId="same", threadId="topic-2")
    emit(host, binding, "media", **member, text="", contentType="video")
    expect(host, ack(binding, "text", "ignored"), ack(binding, "outsider", "ignored"),
           ack(binding, "dm", "ignored"), ack(binding, "one"), ack(binding, "two"), ack(binding, "media"))
    first, second, media = rows()
    assert first["audience"] != second["audience"]
    assert [json.loads(x["im_event"])["threadId"] for x in (first, second)] == ["topic-1", "topic-2"]
    assert media["status"] == "unsupported" and not media["text"]


def test_slow_ack_for_one_app_does_not_block_another_app_or_provider(client, host, monkeypatch):
    arrived, release = threading.Event(), threading.Event()
    request = host.request

    def pause(method, params, **kwargs):
        if method == "channels.ack" and params["accountId"] == first["accountId"]:
            arrived.set()
            release.wait(2 * TIMEOUT)
        return request(method, params, **kwargs)

    monkeypatch.setattr(host, "request", pause)
    _, first = online(client, host)
    _, second = online(client, host, form=FORM | {"appId": "second-app", "appSecret": SECOND})
    _, third = online(client, host, path=OFFLINE, form={"selfId": SELF, "policyRevision": 0})
    try:
        emit(host, first, "same")
        assert arrived.wait(TIMEOUT)
        emit(host, second, "same")
        expect(host, ack(second, "same"))
        emit(host, third, "same")
        expect(host, ack(second, "same"), ack(third, "same"))
    finally:
        release.set()
    expect(host, ack(second, "same"), ack(third, "same"), ack(first, "same"))
    assert len({r["audience"] for r in rows()}) == 3


def test_stale_status_or_other_host_cannot_demote_a_current_channel(client, host):
    live, first = online(client, host)
    current = grant(client, live, ownerPeerId="replacement-owner")
    latest = host.connects[-1]["binding"]
    assert first["channelId"] != latest["channelId"]
    for old in (first, dict(latest, policyRevision=first["policyRevision"]), dict(latest, selfId="wrong")):
        runtime.event("channel.status", {**old, "status": "identity_mismatch"}, origin_request=host.request)
    assert by_id(client)[live["accountId"]] == current
    runtime.event("channel.status", {**latest, "status": "attention_required"}, origin_request=Host().request)
    assert by_id(client)[live["accountId"]] == current
    emit(host, first, "obsolete")
    emit(host, latest, "superseded-sender")
    emit(host, latest, "latest", senderId="replacement-owner")
    expect(host, ack(latest, "superseded-sender", "ignored"), ack(latest, "latest"))
    row, = rows()
    assert row["sender_id"] == "replacement-owner" and row["raw_external_id"] == "latest"


def test_retirement_during_an_already_queued_write_cannot_ack_the_new_generation(client, host, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    record = runtime.im.record

    def delayed(data, current):
        if data["inboxId"] == "same" and data["channelId"] == old["channelId"]:
            entered.set()
            release.wait(2 * TIMEOUT)
        return record(data, current)

    monkeypatch.setattr(runtime.im, "record", delayed)
    live, old = online(client, host)
    try:
        emit(host, old, "same", text="pre-rotation")
        assert entered.wait(TIMEOUT)
        rotated = save(client, FORM | select(live) | {"appSecret": SECOND})
        connect(client, grant(client, rotated, ownerPeerId=OWNER))
        new = host.connects[-1]["binding"]
        assert new["channelId"] != old["channelId"]
        emit(host, old, "late")
        emit(host, new, "same", text="post-rotation")
        expect(host, ack(new, "same"))
    finally:
        release.set()
    drained()
    assert received(host) == [ack(new, "same")]
    row, = rows()
    assert row["text"] == "post-rotation"


def test_policy_update_wins_over_an_inflight_credential_probe(client, host, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    request = host.request

    def block_rotation(method, params, **kwargs):
        if method == "channels.probe" and params["credential"] == SECOND:
            entered.set()
            release.wait(2 * TIMEOUT)
        return request(method, params, **kwargs)

    monkeypatch.setattr(host, "request", block_rotation)
    live, first = online(client, host)
    body = FORM | select(live) | {"appSecret": SECOND}
    with ThreadPoolExecutor(max_workers=1) as pool:
        response = pool.submit(client.post, BOT + "/credentials", json=body)
        try:
            assert entered.wait(TIMEOUT)
            emit(host, first, "before")
            expect(host, ack(first, "before"))
            fresh = grant(client, live, ownerPeerId="second-owner")
        finally:
            release.set()
        denied(response.result(timeout=TIMEOUT), "STALE_CONFIG")
    current = host.connects[-1]["binding"]
    assert len(host.connects) == 2 and host.stops == [channel(host.connects[0])]
    assert by_id(client)[live["accountId"]] == fresh
    assert SECOND not in json.dumps(credential_records())
    emit(host, first, "late")
    emit(host, current, "correct", senderId="second-owner")
    expect(host, ack(first, "before"), ack(current, "correct"))
    assert [r["raw_external_id"] for r in rows()] == ["before", "correct"]


def test_departed_connect_response_cannot_resurrect_a_disconnected_account(client, host, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    request = host.request

    def delayed(method, params, **kwargs):
        reply = request(method, params, **kwargs)
        if method == "channels.connect":
            entered.set()
            release.wait(2 * TIMEOUT)
        return reply

    monkeypatch.setattr(host, "request", delayed)
    ready = grant(client, save(client), ownerPeerId=OWNER)
    with ThreadPoolExecutor(max_workers=1) as pool:
        response = pool.submit(client.post, BOT + "/connect", json=select(ready))
        try:
            assert entered.wait(TIMEOUT)
            binding = host.connects[0]["binding"]
            connecting = by_id(client)[ready["accountId"]]
            assert connecting["status"] == "connecting"
            stopped = ok(client.post(BOT + "/disconnect", json=select(connecting)))
        finally:
            release.set()
        denied(response.result(timeout=TIMEOUT), "STALE_CONFIG")
    assert host.stops == [channel(host.connects[0])]
    runtime.event("channel.status", {**binding, "status": "connected"}, origin_request=host.request)
    emit(host, binding, "late")
    drained()
    assert not host.acks and not rows()
    assert by_id(client)[ready["accountId"]] == stopped
    assert stopped["status"] == "disconnected" and not stopped["enabled"]


def test_write_failure_never_acknowledges_or_allows_later_frames_to_pass(client, host):
    _, binding = online(client, host)
    with db.tx() as conn:
        conn.execute(f"""CREATE TEMP TRIGGER abort_ingress BEFORE INSERT ON inbox
                         WHEN NEW.raw_external_id = 'failed' BEGIN SELECT RAISE(ABORT,'{RAW}'); END""")
    emit(host, binding, "first")
    emit(host, binding, "failed")
    emit(host, binding, "later")
    drained()
    assert received(host) == [ack(binding, "first")]
    assert [r["raw_external_id"] for r in rows()] == ["first"]
    with db.tx() as conn:
        conn.execute("DROP TRIGGER abort_ingress")
    emit(host, binding, "later")
    emit(host, binding, "failed")
    emit(host, binding, "later")
    expect(host, *[ack(binding, key) for key in ("first", "failed", "later")])
    assert [r["raw_external_id"] for r in rows()] == ["first", "failed", "later"]


def test_one_full_sqlite_lane_never_prevents_existing_duplicates_or_another_account(client, host):
    _, full = online(client, host)
    _, free = online(client, host, form=FORM | {"appId": "queue-b"})
    for index in range(128):
        emit(host, full, str(index))
    saved = [ack(full, str(index)) for index in range(128)]
    expect(host, *saved)
    emit(host, full, "duplicate", externalMessageId="1")
    emit(host, full, "128")
    drained()
    saved.append(ack(full, "duplicate", "duplicate"))
    assert received(host) == saved and len(rows()) == 128
    emit(host, free, "128")
    saved.append(ack(free, "128"))
    expect(host, *saved)
    for row in rows()[:2]:
        delivery_ledger.set_inbox_status(row["id"], "completed", None)
    for event_id in ("129", "128", "129"):
        emit(host, full, event_id)
    expect(host, *saved, ack(full, "128"), ack(full, "129"))
    assert [(r["account_id"], r["raw_external_id"]) for r in rows()[-3:]] == [
        (free["accountId"], "128"), (full["accountId"], "128"), (full["accountId"], "129"),
    ]


def test_channel_reconnect_required_before_a_paused_frame_can_be_retried(client, host):
    host.connected = {"status": "paused"}
    slot, binding = online(client, host)
    assert slot["status"] == "paused"
    emit(host, binding, "one")
    drained()
    assert not rows() and not host.acks
    runtime.event("channel.status", {**binding, "status": "connected"}, origin_request=host.request)
    emit(host, binding, "one")
    expect(host, ack(binding, "one"))
    runtime.event("channel.status", {**binding, "status": "connected", "actualSelfId": "another-bot"},
                  origin_request=host.request)
    runtime.event("channel.status", {**binding, "status": "connected"}, origin_request=host.request)
    emit(host, binding, "two")
    drained()
    assert by_id(client)[slot["accountId"]]["status"] == "identity_mismatch"
    assert received(host) == [ack(binding, "one")]
    assert [r["raw_external_id"] for r in rows()] == ["one"]


def test_disabled_mod_retires_queued_frames_before_commit_and_other_mod_keeps_running(client, host, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    record = runtime.im.record

    def hold_feishu(data, current):
        if data["source"] == "feishu":
            entered.set()
            release.wait(2 * TIMEOUT)
        return record(data, current)

    monkeypatch.setattr(runtime.im, "record", hold_feishu)
    _, first = online(client, host)
    _, second = online(client, host, path=OFFLINE, form={"selfId": SELF, "policyRevision": 0})
    try:
        emit(host, first, "pending")
        assert entered.wait(TIMEOUT)
        runtime.im.forget_mod("momo.feishu")
        emit(host, first, "retired")
        emit(host, second, "pending")
        expect(host, ack(second, "pending"))
    finally:
        release.set()
    drained()
    assert received(host) == [ack(second, "pending")]
    row, = rows()
    assert row["source"] == "fixture"
    assert not any(r["secret"] for r in credential_records())


def restart(monkeypatch, host):
    # Close through the real coordinator. Never start its scheduler, QQ or network.
    assert runtime.worker_thread is runtime.lock is runtime.active is None
    for key in ("owner", "presentation", "epoch"):
        monkeypatch.setattr(runtime, key, getattr(runtime, key))
    runtime.close()
    assert host.closed.is_set() and runtime.closed.is_set() and not runtime.started
    db.reset()
    runtime.schema()
    delivery_ledger.recover_after_restart()
    resumed = Host()
    monkeypatch.setattr(runtime, "host", resumed)
    monkeypatch.setattr(runtime, "closed", threading.Event())
    monkeypatch.setattr(runtime, "started", True)
    runtime.im.restore()
    return resumed


def test_restart_preserves_dedup_and_rebinds_only_unclaimed_current_policy_work(client, host, monkeypatch):
    live, first = online(client, host)
    emit(host, first, "pre-change")
    expect(host, ack(first, "pre-change"))
    grant(client, live, ownerPeerId="second-owner")
    second = host.connects[-1]["binding"]
    emit(host, second, "ready", senderId="second-owner")
    emit(host, second, "busy", senderId="second-owner")
    expect(host, ack(first, "pre-change"), ack(second, "ready"), ack(second, "busy"))
    before = rows()
    delivery_ledger.set_inbox_status(before[-1]["id"], "processing", None)
    resumed = restart(monkeypatch, host)
    request, = resumed.connects
    latest = request["binding"]
    assert not resumed.probes and latest["channelId"] != second["channelId"]
    assert latest["policyRevision"] == second["policyRevision"]
    after = rows()
    assert [r["id"] for r in after] == [r["id"] for r in before]
    assert after[0]["status"] == "held_scope"
    assert [r["status"] for r in after[1:]] == ["held_inactive", "interrupted"]
    assert [json.loads(row["im_event"])["channelId"] for row in after] == [
        first["channelId"], latest["channelId"], second["channelId"]
    ]
    emit(host, latest, "foreign", senderId="second-owner")
    emit(resumed, second, "retired", senderId="second-owner")
    emit(resumed, latest, "replay", senderId="second-owner", externalMessageId="ready")
    emit(resumed, latest, "new", senderId="second-owner")
    expect(resumed, ack(latest, "replay", "duplicate"), ack(latest, "new"))
    assert [row["raw_external_id"] for row in rows()] == ["pre-change", "ready", "busy", "new"]
    assert len(received(host)) == 3


def test_stop_inbox_rejects_a_writer_that_was_waiting_to_commit(client, host, monkeypatch):
    entered, release = threading.Event(), threading.Event()
    record = runtime.im.record

    def block(data, current):
        entered.set()
        release.wait(2 * TIMEOUT)
        return record(data, current)

    monkeypatch.setattr(runtime.im, "record", block)
    _, binding = online(client, host)
    try:
        emit(host, binding, "pending")
        assert entered.wait(TIMEOUT)
        runtime.stop_inbox()
        emit(host, binding, "after")
    finally:
        release.set()
    drained()
    assert not host.acks and not rows()


def test_retired_policy_cannot_exhaust_new_owners_capacity_across_restart(client, host, monkeypatch):
    live, old = online(client, host)
    for index in range(128):
        emit(host, old, str(index))
    expect(host, *[ack(old, str(index)) for index in range(128)])
    grant(client, live, ownerPeerId="next-owner")
    fresh = host.connects[-1]["binding"]
    emit(host, fresh, "first-live", senderId="next-owner")
    drained()
    assert received(host)[-1] == ack(fresh, "first-live")
    resumed = restart(monkeypatch, host)
    latest = resumed.connects[0]["binding"]
    emit(resumed, latest, "after-restart", senderId="next-owner")
    drained()
    assert received(resumed) == [ack(latest, "after-restart")]
    history = rows()
    assert len(history) == 130
    prior, current = history[:128], history[128:]
    assert all(row["status"] == "held_scope" for row in prior)
    assert [row["raw_external_id"] for row in current] == ["first-live", "after-restart"]


def test_invalid_im_envelope_never_falls_back_to_virtual_even_in_test_mode(client, host, monkeypatch):
    monkeypatch.setattr(runtime, "virtual_enabled", True)
    _, binding = online(client, host)
    for marker in ({"pluginId": binding["pluginId"]}, {"inboxId": "original-event"}):
        runtime.event("inbox", {
            "source": "virtual", "externalMessageId": "spoof", "accountId": binding["accountId"],
            "text": "This frame originated from a real channel", **marker,
        }, origin_request=host.request)
    assert not rows()
    runtime.event("inbox", {"source": "virtual", "accountId": "mock", "externalMessageId": "mock", "text": "ok"})
    row, = rows()
    assert row["source"] == "virtual" and row["text"] == "ok"


def test_closed_host_does_not_receive_credentials_or_mutate_a_live_inbox(client, host):
    _, binding = online(client, host)
    host.close()
    emit(host, binding, "late")
    drained()
    assert not host.acks and not rows()
    request = FORM | {"appId": "another-app", "appSecret": SECOND}
    denied(client.post(BOT + "/credentials", json=request), "CONNECTION_FAILED")
    assert len(host.probes) == 1


@pytest.mark.parametrize("change", ["rotate", "clear", "disconnect", "mod_disabled"])
def test_revocation_retires_only_unfinished_rows_and_never_replays_after_restart(client, host, monkeypatch, change):
    active, old = online(client, host)
    _, offline = online(client, host, path=OFFLINE, form={"selfId": SELF, "policyRevision": 0})
    emit(host, old, "unclaimed")
    emit(host, old, "started")
    emit(host, old, "finished")
    expect(host, *[ack(old, key) for key in ("unclaimed", "started", "finished")])
    emit(host, offline, "unrelated")
    expect(host, *[ack(old, key) for key in ("unclaimed", "started", "finished")], ack(offline, "unrelated"))
    before = rows()
    delivery_ledger.set_inbox_status(before[1]["id"], "processing", None)
    delivery_ledger.set_inbox_status(before[2]["id"], "completed", None)
    if change == "rotate":
        save(client, FORM | select(active) | {"appSecret": SECOND})
    elif change == "clear":
        ok(client.post(BOT + "/credentials", json=select(active) | {"clear": True}))
    elif change == "disconnect":
        ok(client.post(BOT + "/disconnect", json=select(active)))
    else:
        runtime.im.forget_mod("momo.feishu")
    expected = ["held_scope", "held_scope", "completed", "held_inactive"]
    assert [r["status"] for r in rows()] == expected
    resumed = restart(monkeypatch, host)
    assert [r["status"] for r in rows()] == expected
    assert [r["id"] for r in rows()] == [r["id"] for r in before]
    assert [call["binding"]["accountId"] for call in resumed.connects] == [offline["accountId"]]
    assert not resumed.acks
