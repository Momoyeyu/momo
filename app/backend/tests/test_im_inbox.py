"""Isolated transport tests. The raw inbound body and auth material never leave the recorder."""

import threading

import pytest

from app.services import channel_ingress


def event(key, channel, number):
    plugin, account = key
    return dict(pluginId=plugin, accountId=account, channelId=channel, inboxId=str(number),
                source=plugin.removeprefix("momo-"), text="private body", token="credential")


QQ = ("momo-qq", "a")
IM = ("momo-fixture", "a")
OTHER = ("momo-fixture", "b")


@pytest.fixture
def deferred(monkeypatch):
    """Explicitly interleave deliveries, retirement and ACKs without sleeps."""
    work = []

    class Worker:
        def __init__(self, *, target, **kwargs):
            self.task = target

        def start(self):
            work.append(self.task)

    monkeypatch.setattr(channel_ingress.threading, "Thread", Worker)
    return work


def test_legacy_qq_switch_never_allows_retired_frames_to_replace_the_successor(deferred):
    calls, recorded = [], []
    inbox = channel_ingress.QQInbox(lambda data, current: recorded.append(data["channelId"]))

    def send(method, body):
        calls.append(body)

    inbox.submit(event(QQ, "c1", 1), send)
    inbox.submit(event(QQ, "c2", 1), send)
    inbox.submit(event(QQ, "c1", 2), send)
    inbox.submit(event(QQ, "c2", 2), send)
    for run in deferred:
        run()
    assert recorded == ["c2", "c2"]
    assert calls == [dict(pluginId=QQ[0], accountId=QQ[1], channelId="c2", inboxIds=["1", "2"])]


def test_independent_provider_queues_preserve_order_across_interleaved_frames(deferred):
    calls = []
    inbox = channel_ingress.QQInbox(lambda data, current: None if data["source"] == "qq" else "committed")

    def send(method, body):
        assert method == "channels.ack"
        calls.append(body)

    for key in (IM, OTHER):
        inbox.bind(*key, "c1", send)
    for i in range(3):
        for key in (IM, QQ, OTHER):
            inbox.submit(event(key, "c1", i), send)
    assert len(deferred) == 3
    for run in reversed(deferred):
        run()
    assert calls == [
        dict(pluginId=p, accountId=a, channelId="c1", inboxIds=["0", "1", "2"],
             **({} if p == "momo-qq" else {"status": "committed"}))
        for p, a in (OTHER, QQ, IM)
    ]


def test_unbound_changed_or_untrusted_channel_cannot_start_a_writer(deferred):
    inbox = channel_ingress.ChannelInbox(lambda *_: pytest.fail("invalid event reached recorder"))

    def send(*_):
        pytest.fail("unexpected acknowledgment")

    inbox.submit(event(IM, "c1", 1), send)
    inbox.bind(*IM, "c1", send)
    for patch in ({"channelId": "c2"}, {"channelId": None}, {"channelId": []}, {"pluginId": "unknown"},
                  {"inboxId": " "}, {"accountId": "other"}, {"inboxId": "x" * 201}):
        inbox.submit({**event(IM, "c1", 1), **patch}, send)
    inbox.submit(event(IM, "c1", 1), lambda *_: None)
    inbox.withdraw(*IM, "c1")
    inbox.submit(event(IM, "c1", 1), send)
    assert not deferred


def test_another_account_is_not_held_by_a_gap_or_a_slow_partial_write(deferred):
    calls, writes = [], []
    full = True

    def store(data, current):
        if data["accountId"] == "a" and data["inboxId"] == "2" and full:
            raise channel_ingress.InboxFull("test")
        writes.append((data["accountId"], data["inboxId"]))
        return "committed"

    def send(method, body):
        calls.append(body)

    inbox = channel_ingress.ChannelInbox(store)
    for key in (IM, OTHER):
        inbox.bind(*key, "c1", send)
        for i in (1, 2, 3):
            inbox.submit(event(key, "c1", i), send)
    deferred.pop(0)()
    assert writes == [("a", "1")]
    assert calls == [dict(pluginId=IM[0], accountId="a", channelId="c1", inboxId="1", status="committed")]
    full = False
    inbox.submit(event(IM, "c1", 3), send)
    inbox.submit(event(OTHER, "c1", 4), send)
    deferred.pop(0)()
    assert calls[-1]["accountId"] == "b"
    assert calls[-1]["inboxIds"] == ["1", "2", "3", "4"]
    for number in (2, 3):
        inbox.submit(event(IM, "c1", number), send)
    assert len(deferred) == 1
    deferred.pop(0)()
    assert calls[-1]["inboxIds"] == ["2", "3"]
    assert writes[-2:] == [("a", "2"), ("a", "3")]


def test_statuses_are_not_coalesced_across_a_different_outcome_and_do_not_leak(deferred, caplog):
    calls = []
    outcomes = ["committed", "committed", "ignored", "duplicate", "ignored", "committed", "private body"]

    def store(data, current):
        return outcomes[int(data["inboxId"])]

    def send(method, body):
        calls.append(body)

    inbox = channel_ingress.ChannelInbox(store)
    inbox.bind(*IM, "c1", send)
    for i in range(len(outcomes)):
        inbox.submit(event(IM, "c1", i), send)
    deferred.pop(0)()
    assert [(body["status"], body.get("inboxIds") or [body["inboxId"]]) for body in calls] == [
        ("committed", ["0", "1"]), ("ignored", ["2"]), ("duplicate", ["3"]),
        ("ignored", ["4"]), ("committed", ["5"]),
    ]
    for private in ("private body", "credential"):
        assert private not in str(calls) + caplog.text


def test_replacing_a_blocked_writer_does_not_wait_for_a_foreign_write_or_send_its_ack():
    started, release = threading.Event(), threading.Event()
    complete = threading.Event()
    calls, writes = [], []

    def store(data, current):
        channel = data["channelId"]
        if channel == "old":
            started.set()
            release.wait(5)
        if current():
            writes.append(channel)
        return "committed"

    def send(method, body):
        calls.append(body["channelId"])
        if set(calls) == {"new", "other"}:
            complete.set()

    inbox = channel_ingress.ChannelInbox(store)
    try:
        inbox.bind(*IM, "old", send)
        inbox.submit(event(IM, "old", 1), send)
        assert started.wait(2)
        inbox.bind(*IM, "new", send)
        inbox.bind(*OTHER, "other", send)
        inbox.submit(event(IM, "old", 2), send)
        inbox.withdraw(*IM, "old")
        inbox.submit(event(IM, "new", 1), send)
        inbox.submit(event(OTHER, "other", 1), send)
        assert complete.wait(2)
    finally:
        release.set()
        workers = inbox.withdraw()
        if workers:
            workers.join(timeout=2)
    assert sorted(calls) == sorted(writes) == ["new", "other"]


def test_ack_after_a_reconnect_carries_the_old_channel_and_cannot_advance_new_queue():
    started, release, done = threading.Event(), threading.Event(), threading.Event()
    calls = []

    def send(method, body):
        if body["channelId"] == "old":
            started.set()
            release.wait(5)
        calls.append((body["channelId"], body["inboxId"]))
        if body["channelId"] == "new":
            done.set()

    inbox = channel_ingress.ChannelInbox(lambda *_: "committed")
    try:
        inbox.bind(*IM, "old", send)
        inbox.submit(event(IM, "old", 1), send)
        assert started.wait(2)
        inbox.bind(*IM, "new", send)
        inbox.submit(event(IM, "new", 1), send)
        assert done.wait(2)
        assert calls == [("new", "1")]
    finally:
        release.set()
        workers = inbox.withdraw()
        if workers:
            workers.join(timeout=2)
    assert calls == [("new", "1"), ("old", "1")]


def test_failed_storage_and_ack_are_private_and_do_not_consume_the_retry(deferred, caplog):
    calls, attempts = [], []

    def store(data, current):
        attempts.append(data["inboxId"])
        if len(attempts) == 1:
            raise OSError("private body")
        return "duplicate"

    def send(method, body):
        calls.append(body)
        if len(calls) == 1:
            raise OSError("credential")

    inbox = channel_ingress.ChannelInbox(store)
    inbox.bind(*IM, "c1", send)
    for _ in range(3):
        inbox.submit(event(IM, "c1", 1), send)
        deferred.pop(0)()
    assert len(calls) == 2 and calls[0] == calls[1]
    assert attempts == ["1", "1", "1"]
    assert "private body" not in caplog.text and "credential" not in caplog.text


def test_bound_methods_match_the_same_instance_and_reject_an_equal_impostor(deferred):
    calls = []

    class Host:
        def __init__(self, name):
            self.name = name

        def __eq__(self, other):
            return True

        def request(self, method, body):
            calls.append((self.name, body.get("inboxIds") or [body["inboxId"]]))

    host = Host("current")
    other = Host("impostor")
    inbox = channel_ingress.ChannelInbox(lambda *_: "committed")
    inbox.bind(*IM, "c1", host.request, source="fixture")
    assert host.request is not host.request
    assert inbox.submit(event(IM, "c1", 1), host.request)
    inbox.bind(*IM, "c1", host.request, source="fixture")
    assert not inbox.submit(event(IM, "c1", 2), other.request)
    assert not inbox.submit(event(IM, "c1", 3), other)
    assert inbox.submit(event(IM, "c1", 4), host.request)
    # The same bound request queues both ids in one worker.
    assert len(deferred) == 1
    deferred.pop()()
    assert calls == [("current", ["1", "4"])]


def test_spoofed_sources_do_not_rotate_or_create_a_queue(deferred):
    calls = []
    recorded = []

    def send(method, body):
        calls.append(body)

    def store(data, _):
        recorded.append(data["inboxId"])
        return "committed" if data["source"] != "qq" else None

    inbox = channel_ingress.ChannelInbox(store)
    inbox.bind(*IM, "c1", send, source="fixture")
    assert inbox.submit(event(QQ, "q1", 1), send)
    for source in ("virtual", "meeting", "qq", "", None, [], "other"):
        assert not inbox.submit({**event(IM, "c1", 2), "source": source}, send)
    for source in ("virtual", "meeting", "fixture", "", None):
        assert not inbox.submit({**event(QQ, "q2", 3), "source": source}, send)
    assert inbox.submit(event(IM, "c1", 4), send)
    for run in deferred:
        run()
    assert recorded == ["1", "4"]
    assert calls == [
        dict(pluginId=QQ[0], accountId="a", channelId="q1", inboxId="1"),
        dict(pluginId=IM[0], accountId="a", channelId="c1", inboxId="4", status="committed"),
    ]


def test_retired_bindings_and_writers_cannot_revive_after_a_profile_swap(deferred):
    calls = []

    def send(method, body):
        calls.append(body)

    inbox = channel_ingress.ChannelInbox(lambda *_: "committed")
    inbox.bind(*IM, "c1", send, source="fixture")
    inbox.submit(event(IM, "c1", "same"), send)
    inbox.withdraw()
    assert not inbox.submit(event(IM, "c1", "same"), send)
    inbox.bind(*IM, "c2", send, source="fixture")
    inbox.submit(event(IM, "c2", "same"), send)
    for run in deferred:
        run()
    assert calls == [dict(pluginId=IM[0], accountId="a", channelId="c2", inboxId="same", status="committed")]


@pytest.mark.parametrize("invalid", [None, "failed", "deferred", "credential", {}, [], False, 1])
def test_only_explicit_closed_im_statuses_can_be_acknowledged(deferred, invalid):
    calls = []

    def send(method, body):
        calls.append(body)

    inbox = channel_ingress.ChannelInbox(lambda *_: invalid)
    inbox.bind(*IM, "c1", send, source="fixture")
    inbox.submit(event(IM, "c1", 1), send)
    deferred.pop(0)()
    assert not calls


def test_admission_limits_and_ordered_redelivery_are_per_account(deferred):
    calls = []

    def send(method, body):
        calls.append((body["accountId"], body.get("inboxIds") or [body["inboxId"]]))

    inbox = channel_ingress.ChannelInbox(lambda *_: "committed")
    for key in (IM, OTHER):
        inbox.bind(*key, "c1", send)
    for i in range(inbox.LIMIT):
        assert inbox.submit(event(IM, "c1", i), send)
    assert not inbox.submit(event(IM, "c1", inbox.LIMIT), send)
    assert inbox.submit(event(OTHER, "c1", 1), send)
    assert not inbox.submit(event(IM, "c1", inbox.LIMIT + 1), send)
    for run in reversed(deferred):
        run()
    assert calls == [("b", ["1"]), ("a", [str(i) for i in range(inbox.LIMIT)])]
    inbox.bind(*IM, "c1", send)
    assert not inbox.submit(event(IM, "c1", inbox.LIMIT + 1), send)
    assert inbox.submit(event(IM, "c1", inbox.LIMIT), send)
    assert inbox.submit(event(IM, "c1", inbox.LIMIT + 1), send)
    deferred.pop()()
    assert calls[-1] == ("a", ["128", "129"])


def test_targeted_disconnect_in_ack_suppresses_remaining_old_acks_only(deferred):
    calls = []

    def store(data, current):
        return "committed" if data["inboxId"] == "1" else "duplicate"

    def send(method, body):
        calls.append((body["accountId"], body["channelId"], body["status"]))
        if body["accountId"] == "a" and body["channelId"] == "c1":
            inbox.withdraw(*IM, "c1")
            inbox.bind(*IM, "c2", send)

    inbox = channel_ingress.ChannelInbox(store)
    for key in (IM, OTHER):
        inbox.bind(*key, "c1", send)
        for number in (1, 2):
            assert inbox.submit(event(key, "c1", number), send)
    deferred.pop(0)()
    assert not inbox.submit(event(IM, "c1", 2), send)
    assert inbox.submit(event(IM, "c2", 2), send)
    for run in deferred:
        run()
    assert calls == [
        ("a", "c1", "committed"), ("b", "c1", "committed"),
        ("b", "c1", "duplicate"), ("a", "c2", "duplicate"),
    ]


def test_bound_qq_cannot_downgrade_to_implicit_reconnect_even_after_withdrawal(deferred):
    inbox = channel_ingress.ChannelInbox(lambda *_: pytest.fail("unexpected write"))

    def send(*_):
        pytest.fail("unexpected acknowledgment")

    inbox.bind(*QQ, "c1", send, source="qq")
    assert not inbox.submit(event(QQ, "c2", 1), send)
    inbox.withdraw(*QQ)
    assert not inbox.submit(event(QQ, "c1", 1), send)
    assert not inbox.submit(event(QQ, "c2", 1), send)
    assert not deferred


def test_cannot_bind_pseudo_providers_or_malformed_ids(deferred):
    inbox = channel_ingress.ChannelInbox(lambda *_: pytest.fail("unexpected write"))

    def send(*_):
        pytest.fail("unexpected acknowledgment")

    for key, source in ((IM, "qq"), (QQ, "fixture"), (IM, "virtual"), (IM, "meeting")):
        with pytest.raises(ValueError):
            inbox.bind(*key, "c1", send, source=source)
    for channel in (None, "", " a", "a\x7fb", "a\x00b", "\ud800", "🚀" * 101):
        with pytest.raises(ValueError):
            inbox.bind(*IM, channel, send)
        assert not inbox.submit(event(IM, channel, 1), send)
    assert not deferred


def test_worker_unavailable_can_retry_without_leaking_or_accepting_later_frames(deferred, monkeypatch, caplog):
    calls = []

    def send(method, body):
        calls.append(body["inboxId"])

    def failed_start(self):
        raise RuntimeError("credential")

    inbox = channel_ingress.ChannelInbox(lambda *_: "committed")
    inbox.bind(*IM, "c1", send)
    with monkeypatch.context() as patch:
        patch.setattr(channel_ingress.threading.Thread, "start", failed_start)
        assert not inbox.submit(event(IM, "c1", 1), send)
    assert not inbox.submit(event(IM, "c1", 2), send)
    assert inbox.submit(event(IM, "c1", 1), send)
    deferred.pop()()
    assert calls == ["1"]
    assert "credential" not in caplog.text


def test_retired_qq_cannot_reopen_through_an_unversioned_packet(deferred):
    calls = []

    def send(method, body):
        calls.append(body)

    inbox = channel_ingress.QQInbox(lambda *_: None)
    assert inbox.submit(event(QQ, "old", 1), send)
    inbox.withdraw(*QQ, "old")
    assert not inbox.submit(event(QQ, "old", 2), send)
    assert not inbox.submit(event(QQ, None, 3), send)
    assert inbox.submit(event(QQ, "new", 4), send)
    for run in deferred:
        run()
    assert calls == [dict(pluginId=QQ[0], accountId="a", channelId="new", inboxId="4")]

@pytest.mark.parametrize("failure", ["store", "capacity", "thread"])
def test_expired_host_attempt_cannot_leave_a_permanent_gap(deferred, monkeypatch, failure):
    """Eight retries share one two-second lease; later frames do not renew it."""
    clock, writes = [0.0], []
    monkeypatch.setattr(channel_ingress.time, "monotonic", lambda: clock[0])
    def store(data, _current):
        if data["inboxId"] == "first":
            raise channel_ingress.InboxFull()
        writes.append(data["inboxId"])
        return "committed"

    def request(*args):
        pass

    inbox = channel_ingress.ChannelInbox(store)
    inbox.bind(*IM, "channel", request)
    first, next_item = (event(IM, "channel", item) for item in ("first", "next"))
    if failure == "capacity":
        inbox.LIMIT = 1
        assert inbox.submit(event(IM, "channel", "old"), request)
        assert not inbox.submit(first, request)
        deferred.pop()()
    elif failure == "thread":
        with monkeypatch.context() as m:
            def unavailable(self):
                raise RuntimeError("unavailable")
            m.setattr(channel_ingress.threading.Thread, "start", unavailable)
            assert not inbox.submit(first, request)
    else:
        assert inbox.submit(first, request)
        deferred.pop()()
    for index in range(1, 8):
        clock[0] = index / 4
        assert not inbox.submit(next_item, request)
        assert inbox.submit(first, request)
        deferred.pop()()
    clock[0] = 1.99
    assert not inbox.submit(next_item, request)
    clock[0] = 2.01
    assert inbox.submit(next_item, request)
    deferred.pop()()
    assert writes[-1] == "next" and writes.count("next") == 1


def test_legacy_qq_keeps_order_until_its_actual_retry_or_retirement(deferred, monkeypatch):
    clock, calls = [0.0], []
    monkeypatch.setattr(channel_ingress.time, "monotonic", lambda: clock[0])
    def store(data, _current):
        if not clock[0]:
            raise channel_ingress.InboxFull()
        calls.append(data["inboxId"])

    def request(*args):
        pass

    inbox = channel_ingress.ChannelInbox(store)
    assert inbox.submit(event(QQ, "c", "lost"), request)
    deferred.pop()()
    clock[0] = 120
    assert not inbox.submit(event(QQ, "c", "later"), request)
    assert inbox.submit(event(QQ, "c", "lost"), request)
    assert inbox.submit(event(QQ, "c", "later"), request)
    deferred.pop()()
    assert calls == ["lost", "later"]
