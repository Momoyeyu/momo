"""The desktop bridge is private, bounded and independent of installed Node binaries."""
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
import threading

import pytest

from app.adapters.pipe import Pipe
from app.core import worker_link
from app.core.plugin_host import HostError, PluginHost
from app.services import pi_transport


@pytest.fixture
def desktop(monkeypatch):
    pi_transport.shutdown()
    monkeypatch.setattr(PluginHost, "_start_stdio", lambda _: pytest.fail("Unexpected standalone host"))
    monkeypatch.setattr(pi_transport._Connection, "_start_stdio",
                        staticmethod(lambda: pytest.fail("Unexpected standalone Pi")))
    frames = []
    worker_link.install(frames.append)
    yield frames
    pi_transport.shutdown()
    worker_link.shutdown()


def _reply(frame, packet):
    worker_link.receive({**frame, "op": "packet", "packet": packet})


def test_no_desktop_bridge_leaves_standalone_launch_available():
    assert worker_link.open_channel("plugin") is None
    assert worker_link.open_channel("pi") is None


def test_private_actors_cannot_cross_channels_or_deliver_after_close(desktop):
    channel = worker_link.open_channel("pi")
    opened = desktop[0]
    _reply({**opened, "worker": "plugin"}, {"id": "forged"})
    _reply({**opened, "channel": "other"}, {"id": "other"})
    _reply(opened, {"id": "admitted"})
    channel.close()
    channel.close()
    _reply(opened, {"id": "late"})
    assert [packet["id"] for packet, _ in channel.packets()] == ["admitted"]
    assert [frame["op"] for frame in desktop] == ["open", "close"]
    with pytest.raises(ConnectionError):
        channel.send({})


@pytest.mark.parametrize("worker", ["pi", "plugin"])
def test_limits_are_applied_to_the_serialized_packet_once(worker, monkeypatch):
    data = BytesIO()
    transport = Pipe(BytesIO(), data)
    packet = {"text": "你好🎉"}
    size = len(json.dumps(packet, separators=(",", ":"), ensure_ascii=False).encode())
    monkeypatch.setitem(worker_link._REQUEST_LIMITS, worker, size)
    worker_link.install(transport.send)
    try:
        channel = worker_link.open_channel(worker)
        channel.send(packet)
        written = data.tell()
        with pytest.raises(ValueError, match="limit"):
            channel.send({"text": packet["text"] + "."})
        assert data.tell() == written
    finally:
        worker_link.shutdown()


def test_pi_drop_aborts_once_and_unblocks_concurrent_mailboxes(desktop):
    pi_transport.prewarm()
    assert pi_transport._connection.process is None
    with pi_transport.session({}) as first:
        with pi_transport.session({}) as second:
            assert first.conn is second.conn
            _reply(desktop[0], {"type": "done", "runId": first.id})
            assert list(first.packets(lambda: False)) == [{"type": "done", "runId": first.id}]
        assert desktop[-1]["packet"] == {"type": "abort", "runId": second.id}
    with pi_transport.session({}) as broken:
        worker_link.shutdown()
        with pytest.raises(pi_transport.HarnessDisconnected):
            list(broken.packets(lambda: False))
    assert sum(frame.get("packet", {}).get("type") == "abort" for frame in desktop) == 1


def test_backpressure_retires_the_overflowing_endpoint_only(desktop, monkeypatch):
    monkeypatch.setattr(worker_link, "_MAX_QUEUE_BYTES", 8)
    other = worker_link.open_channel("plugin")
    with pi_transport.session({}) as run:
        _reply(desktop[1], {"type": "done", "runId": run.id})
        with pytest.raises(pi_transport.HarnessDisconnected):
            list(run.packets(lambda: False))
        run.conn._reader.join(timeout=1)
    assert desktop[-1]["op"] == "close" and desktop[-1]["channel"] == desktop[1]["channel"]
    assert not other.closed


class HostPeer:
    """A synchronous transport sender; only the plugin reader may run callbacks."""
    def __init__(self):
        self.requests = []
        self.events = []
        self.waiting = threading.Event()
        self.terminating = threading.Event()
        self.shutdown_packet = None

    def send(self, frame):
        self.requests.append(frame)
        if frame["op"] != "send":
            return
        packet = frame["packet"]
        method = packet["method"]
        if method == "wait":
            self.waiting.set()
        elif method == "shutdown":
            self.shutdown_packet = frame
            self.terminating.set()
        else:
            self.complete(frame, {"hostInstance": frame["channel"]} if method == "hello" else {})

    @staticmethod
    def complete(frame, result):
        _reply(frame, {"v": 1, "id": frame["packet"]["id"], "ok": True, "result": result})


@pytest.fixture
def guest():
    peer = HostPeer()
    worker_link.install(peer.send)
    host = PluginHost("session-test", lambda *event: peer.events.append(event), lambda: 5)
    try:
        host.start()
        assert host.process is None and "purpose" not in peer.requests[0]
        yield host, peer
    finally:
        worker_link.shutdown()
        host.close()


def test_plugin_death_resolves_waiters_and_pauses_attention_once(guest):
    host, peer = guest
    with ThreadPoolExecutor(max_workers=1) as executor:
        pending = executor.submit(host.request, "wait")
        assert peer.waiting.wait(timeout=1)
        worker_link.receive({**peer.requests[0], "op": "closed"})
        with pytest.raises(HostError, match="disconnected"):
            pending.result(timeout=1)
    host._reader_thread.join(timeout=1)
    assert peer.events == [("host.paused", {"reason": "disconnected"})]
    with pytest.raises(HostError, match="unavailable"):
        host.request("status")
    assert not host.pending


def test_shutdown_is_exclusive_but_accepts_last_receipts(guest):
    host, peer = guest
    with ThreadPoolExecutor(max_workers=2) as executor:
        closing = [executor.submit(host.close) for _ in range(2)]
        assert peer.terminating.wait(timeout=1)
        with pytest.raises(HostError, match="unavailable"):
            host.request("status")
        receipt = {"status": "delivered"}
        _reply(peer.shutdown_packet, {"v": 1, "event": "receipt", "data": receipt})
        peer.complete(peer.shutdown_packet, {"stopped": True})
        for task in closing:
            task.result(timeout=1)
    assert peer.events == [("receipt", receipt)]
    assert sum(frame["op"] == "close" for frame in peer.requests) == 1
    assert sum(frame.get("packet", {}).get("method") == "shutdown" for frame in peer.requests) == 1
    assert not host.pending


@pytest.mark.parametrize("outcome", [
    "retired", "unconfirmed", "bridge_lost", "retire_timeout", "missing_proof", "malformed_proof",
])
def test_probe_success_requires_host_drain_and_owned_exit(outcome):
    from app.core.mcp import McpHub

    peer = HostPeer()
    local_close = threading.Event()

    def route(frame):
        if frame["op"] == "close":
            local_close.set()
        if frame.get("packet", {}).get("method") == "plugins.listTools":
            peer.complete(frame, {"tools": [{"name": "echo"}]})
        else:
            peer.send(frame)

    worker_link.install(route)
    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            result = executor.submit(McpHub().probe, {"transport": "stdio", "command": "synthetic"})
            assert peer.terminating.wait(timeout=2)
            opened = peer.requests[0]
            assert opened["purpose"] == "probe"
            peer.complete(peer.shutdown_packet, {"stopped": outcome != "unconfirmed"})
            try:
                # An acknowledgement is not proof that the worker has exited.
                assert not local_close.wait(.1)
                assert not result.done()
            finally:
                if outcome == "bridge_lost":
                    worker_link.shutdown()
                else:
                    closed = {**opened, "op": "closed"}
                    if outcome != "missing_proof":
                        closed["retired"] = "true" if outcome == "malformed_proof" else outcome != "retire_timeout"
                    worker_link.receive(closed)
            expected = ({"ok": True, "tools": 1} if outcome == "retired"
                        else {"ok": False, "tools": 0, "error": "unavailable"})
            assert result.result(timeout=1) == expected
    finally:
        worker_link.shutdown()


def test_desktop_parent_loss_never_falls_back_to_yaml_or_extra_node(monkeypatch):
    from app.core import runtime_link, state
    monkeypatch.setattr(runtime_link, "_native_process", False)
    monkeypatch.setattr(state, "_committed", None)
    state.STATE_PATH.write_text("legacy: intact", encoding="utf8")
    runtime_link.install(lambda _: None, native=True)
    worker_link.install(lambda _: None)
    worker_link.shutdown()
    runtime_link.shutdown()
    assert runtime_link.managed()
    with pytest.raises((OSError, RuntimeError)):
        state.write_state({"draft": "interrupted"})
    assert state.STATE_PATH.read_text(encoding="utf8") == "legacy: intact"
    for kind in ("pi", "plugin"):
        with pytest.raises(ConnectionError):
            worker_link.open_channel(kind)
    with pytest.raises(RuntimeError):
        runtime_link.install(lambda _: None)


def test_slow_heartbeat_reply_within_the_host_deadline_keeps_the_session(guest):
    host, peer = guest
    waiting = threading.Event()
    resumed = threading.Event()
    slow = None
    original = peer.send

    def hold_one(frame):
        nonlocal slow
        if frame.get("packet", {}).get("method") == "heartbeat":
            if slow is None:
                slow = frame
                waiting.set()
                return
            resumed.set()
        original(frame)

    host.channel._send = hold_one
    assert waiting.wait(2)
    # Reproduce the former 2 s cutoff while the 5 s host grant is valid.
    assert not resumed.wait(2.25)
    peer.complete(slow, {"paused": False, "activityEpoch": 5})
    assert resumed.wait(2)
    assert peer.events == []


def test_timeout_does_not_kill_monitoring_or_pause_a_newer_epoch(monkeypatch):
    from app.core import plugin_host
    epoch = 7
    events = []
    host = PluginHost("owner", lambda *args: events.append(args), lambda: epoch)
    seen = []

    def ping(method, body, timeout):
        nonlocal epoch
        assert method == "heartbeat"
        seen.append(body["activityEpoch"])
        if len(seen) == 1:
            epoch = 8
            raise plugin_host.HeartbeatTimeout("late acknowledgement")
        if len(seen) == 2:
            raise plugin_host.HeartbeatTimeout("lost acknowledgement")
        host.closed.set()
        return {"paused": True, "activityEpoch": epoch}

    monkeypatch.setattr(host.closed, "wait", lambda interval: host.closed.is_set())
    monkeypatch.setattr(host,"request",ping)
    host._heartbeat()
    assert seen == [7,8,8]
    assert events == [("host.paused", {"reason":"heartbeat_failed","activityEpoch":8})]
