"""Native startup and lease commands must preserve the Web contract."""

import asyncio
import json
import os
from pathlib import Path
from types import SimpleNamespace
import subprocess
import sys

import pytest
from fastapi.testclient import TestClient
from app.adapters.desktop import Exchange
from app.adapters.queries import NativeOperations, native_operations
from app.api.application import routes
from app.main import app
from app.services import intro

READS = {
    "runtime.health": "/api/health",
    "runtime.resources": "/api/resources/status",
    "session.snapshot": "/api/meeting",
    "computer.access": "/api/computer/access",
    "computer.status": "/api/computer/status",
    "intro.snapshot": "/api/intro",
    "onboarding.snapshot": "/api/onboarding",
    "mods.list": "/api/mods",
    "extensions.activities": "/api/extensions/activities",
    "conversation.history": "/api/life/history?limit=100",
    "phone.snapshot": "/api/phone?app=momo-qq",
}


class Reply:
    def __init__(self):
        self.frames = []
        self.data = bytearray()

    def send(self, frame, body=b""):
        self.frames.append(frame)
        self.data.extend(body)


async def invoke(application, command, url, *, untrusted=False, headers=None, body=None, method=None):
    reply = Reply()
    path, _, query = url.partition("?")
    exchange = Exchange(
        reply,
        {"type": "request", "id": 1, "method": method or ("GET" if body is None else "POST"),
         "path": path, "command": command, "query": query, "content-type": "application/json"},
        b"" if body is None else json.dumps(body).encode(),
    )
    if headers is not None:
        exchange.scope["headers"] = headers
    if untrusted:
        exchange.scope["headers"] = [(b"origin", b"https://untrusted.invalid")]
    await exchange.run(application)
    assert reply.frames[-1]["end"] is True
    return reply.frames[0]["status"], json.loads(reply.data)


@pytest.mark.parametrize("command,url", READS.items())
def test_native_read_equals_http_without_initializing_compatibility(monkeypatch, command, url):
    intro.initialize()
    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    expected = TestClient(app).get(url, headers={"x-momo-token": "test" * 10, "origin": "momo://app"})
    native = native_operations(lambda: pytest.fail("Unexpected compatibility routing"))
    assert expected.is_success
    assert asyncio.run(invoke(native, command, url)) == (expected.status_code, expected.json())
    assert asyncio.run(invoke(native, command, url, untrusted=True))[0] == 403


def test_bad_mod_record_cannot_block_first_run_or_start_a_plugin(tmp_path, monkeypatch):
    from app.core.plugin_host import PluginHost

    registry = tmp_path / "mods" / "installed"
    registry.mkdir(parents=True)
    broken = registry / "momo.qq.json"
    broken.write_bytes(b'{"manifest":')
    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    monkeypatch.setattr(PluginHost, "start", lambda *_: pytest.fail("unexpected host launch"))
    monkeypatch.setattr(subprocess, "Popen", lambda *_a, **_kw: pytest.fail("unexpected child"))
    native = native_operations(lambda: pytest.fail("unexpected web fallback"))

    async def exercise():
        catalog, initial = await asyncio.gather(
            invoke(native, "mods.list", "/api/mods"),
            invoke(native, "intro.snapshot", "/api/intro"),
        )
        assert catalog == (200, {"mods": [], "unavailable": ["momo.qq"]})
        assert initial[0] == 200 and initial[1]["phase"] == "setup"
        assert await invoke(native, "intro.snapshot", "/api/intro") == initial

    asyncio.run(exercise())
    assert broken.read_bytes() == b'{"manifest":'


def test_parameter_validation_and_mutations_share_one_router():
    factories = []

    def make():
        factories.append(True)
        return routes(docs=False)

    async def exercise():
        application = NativeOperations(make)
        results = await asyncio.gather(
            *[
                invoke(application, "conversation.history", "/api/life/history?limit=wrong")
                for _ in range(6)
            ]
        )
        assert all(status == 422 for status, _ in results)
        assert len(factories) == 1
        status, _ = await invoke(application, "conversation.history", "/api/life/history?before=2&limit=3")
        assert status == 200
        assert len(factories) == 1

    asyncio.run(exercise())


def test_native_startup_does_not_import_the_web_server_or_neural_runtimes(tmp_path):
    code = """
import sys
from app.adapters.desktop import serve
from app.adapters.queries import native_operations
for name in ['fastapi','uvicorn','onnxruntime','sherpa_onnx','av','numpy','PIL.Image']:
    assert name not in sys.modules, name
"""
    subprocess.run(
        [sys.executable, "-c", code],
        env={**os.environ, "MOMO_DATA_DIR": str(tmp_path)},
        cwd=Path(__file__).resolve().parents[1],
        timeout=20,
        check=True,
    )


def test_native_access_needs_the_renderer_even_with_a_capability(monkeypatch):
    from app.services import app_permissions

    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    monkeypatch.setattr(app_permissions, "native_desktop", lambda: True)
    token = (b"x-momo-token", b"test" * 10)
    native = native_operations(lambda: pytest.fail("Unexpected compatibility routing"))
    args = (native, "computer.access", "/api/computer/access")
    for headers in ([token], [(b"origin", b"https://untrusted.invalid"), token],
                    [(b"origin", b"momo://app"), (b"authorization", b"Bearer " + token[1])]):
        assert asyncio.run(invoke(*args, headers=headers))[0] == 403
    assert not app_permissions.permissions.file().exists()
    for choice in (None, False, True):
        if choice is not None:
            app_permissions.permissions.consent(choice)
        status, data = asyncio.run(invoke(*args))
        assert status == 200 and data == {"available": True, **app_permissions.permissions.status()}
        assert data["granted"] is choice
        if choice is None:
            assert not app_permissions.permissions.file().exists()


def test_first_meeting_keeps_its_lease_while_a_different_route_is_loading(monkeypatch):
    import threading
    from app.services import coordinator, pi_transport, stage_activity, tts_sessions

    started = threading.Event()
    release = threading.Event()
    calls = []

    def slow_routes():
        started.set()
        assert release.wait(10)
        return routes(docs=False)

    def enter(client, lease, *, restore):
        calls.append(("enter", client, lease, restore))
        if client != "test-window":
            raise coordinator.CoordinationError("Another window is using momo")
        return {"leaseId": "test-lease", "epoch": 1, "expiresIn": 15}

    runtime = coordinator.runtime
    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    monkeypatch.setattr(runtime, "enter", enter)
    monkeypatch.setattr(runtime, "heartbeat", lambda *pair: {"owner": list(pair)})
    monkeypatch.setattr(runtime, "leave", lambda *pair: calls.append(("leave", *pair)))
    monkeypatch.setattr(stage_activity, "souvenirs", lambda: ["journal"])
    monkeypatch.setattr(pi_transport, "prewarm", lambda: calls.append("warm"))
    monkeypatch.setattr(tts_sessions.sessions, "wake", lambda: calls.append("wake"))

    async def exercise():
        native = native_operations(slow_routes)
        held = asyncio.create_task(invoke(native, "conversation.history", "/api/life/history?limit=wrong"))
        try:
            assert await asyncio.to_thread(started.wait, 5)

            def send(name, value):
                return invoke(native, "session." + name, "/api/meeting/" + name, body=value)

            rejected = {"clientId": "another-window"}
            assert await send("enter", rejected) == (409, {"detail": "Another window is using momo"})
            client = {"clientId": "test-window"}
            status, data = await send("enter", client)
            assert status == 200 and data["roomMarks"] == ["journal"]
            client["leaseId"] = data["leaseId"]
            assert await send("heartbeat", client) == (200, {"owner": ["test-window", "test-lease"]})
            assert await send("enter", {**client, "restore": True}) == (200, data)
            assert await send("leave", client) == (200, {"ok": True})
            assert not held.done()
        finally:
            release.set()
            await held

    asyncio.run(asyncio.wait_for(exercise(), timeout=8))
    assert calls == [
        ("enter", "another-window", None, False),
        ("enter", "test-window", None, False), "warm", "wake",
        ("enter", "test-window", "test-lease", True), "warm", "wake",
        ("leave", "test-window", "test-lease"), "wake",
    ]


@pytest.mark.parametrize("name", ["enter", "leave", "heartbeat"])
def test_invalid_lease_keeps_web_validation_and_cannot_acquire_ownership(monkeypatch, name):
    from app.services.coordinator import runtime

    monkeypatch.setattr(runtime, name, lambda *a, **kw: pytest.fail("invalid request dispatched"))
    url = "/api/meeting/" + name
    native = native_operations(lambda: routes(docs=False))
    body = {"clientId": "a", "leaseId": "x" * 129}
    status, data = asyncio.run(invoke(native, "session." + name, url, body=body))
    response = TestClient(app).post(url, json=body)
    assert status == response.status_code == 422
    assert data == response.json()


def test_native_system_probe_is_read_only_and_has_the_same_failure_boundary_as_web(monkeypatch):
    from app.contracts.errors import HostError
    from app.services import app_permissions, coordinator

    calls = []

    def probe(method, params=None):
        calls.append((method, params))
        if len(calls) > 2:
            raise HostError("diagnostic-not-for-display")
        return {"screenPermission": False, "inputPermission": True}

    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    monkeypatch.setattr(app_permissions, "native_desktop", lambda: True)
    monkeypatch.setattr(coordinator.runtime, "host", SimpleNamespace(request=probe))
    native = native_operations(lambda: pytest.fail("Loaded compatibility routes during a read"))
    path = "/api/computer/access/system"
    headers = {"x-momo-token": "test" * 10, "origin": "momo://app"}
    args = (native, "computer.permissions", path)
    token_only = [(b"x-momo-token", b"test" * 10)]
    assert asyncio.run(invoke(*args, headers=token_only))[0] == 403
    assert calls == []
    for status in (200, 409):
        response = TestClient(app).get(path, headers=headers)
        assert response.status_code == status
        assert asyncio.run(invoke(*args)) == (status, response.json())
        assert "diagnostic-not-for-display" not in response.text
    assert calls == [("native.permissions", None)] * 4
    monkeypatch.setattr(app_permissions, "native_desktop", lambda: False)
    assert asyncio.run(invoke(*args))[0] == 403
    assert len(calls) == 4


def test_execution_failure_cannot_replay_a_started_lease(monkeypatch):
    from app.services.coordinator import runtime

    starts = []

    def enter(*args, **kwargs):
        starts.append(args)
        raise ValueError("a provider failed after entry")

    monkeypatch.setattr(runtime, "enter", enter)
    native = native_operations(lambda: pytest.fail("Do not retry started operations via another path"))
    reply = Reply()
    packet = {"type": "request", "id": 1, "method": "POST", "command": "session.enter",
              "path": "/api/meeting/enter", "content-type": "application/json"}
    exchange = Exchange(reply, packet, b'{"clientId":"test-owner"}')
    asyncio.run(exchange.run(native))
    assert starts == [("test-owner", None)]
    assert reply.frames == [{"type": "failed", "id": 1}]
    assert not reply.data


def test_native_lease_respects_auth_and_does_not_dispatch_partial_uploads(monkeypatch):
    from app.services.coordinator import runtime

    calls = []

    def enter(*args, **kwargs):
        calls.append(args)
        return {"leaseId": "test-paired"}

    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    monkeypatch.setattr(runtime, "enter", enter)
    body = {"clientId": "test-window"}
    native = native_operations(lambda: pytest.fail("Untrusted or cancelled input must not start a meeting"))
    args = (native, "session.enter", "/api/meeting/enter")
    assert asyncio.run(invoke(*args, untrusted=True, body=body))[0] == 403
    assert not calls

    async def cancel_upload():
        packet = {"type": "request", "id": 1, "method": "POST", "command": "session.enter",
                  "path": "/api/meeting/enter", "upload": True, "content-type": "application/json"}
        reply = Reply()
        request = Exchange(reply, packet, json.dumps(body).encode())
        request.receive_frame({"type": "body", "end": False}, b'{"clientId":')
        request.disconnect()
        await request.run(native_operations(lambda: routes(docs=False)))
        assert not reply.frames

    asyncio.run(cancel_upload())
    assert not calls


def test_native_consent_matches_http_without_loading_other_routes(monkeypatch):
    from app.services import app_permissions
    from app.services.computer import computer
    from app.services.native_control import native_control

    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    monkeypatch.setattr(app_permissions, "native_desktop", lambda: True)
    events = []
    monkeypatch.setattr(computer, "stop", lambda reason: events.append(("capture", reason)))
    monkeypatch.setattr(computer, "revoke_pet_observation", lambda: events.append("revoke"))
    monkeypatch.setattr(native_control, "stop", lambda reason: events.append(("control", reason)))
    native = native_operations(lambda: pytest.fail("Consent waited for unrelated routes"))
    path = "/api/computer/access/consent"
    args = (native, "computer.consent", path)
    headers = {"x-momo-token": "test" * 10, "origin": "momo://app"}
    client = TestClient(app)
    for body in ({"granted": True, "plugin": "browser"}, {"granted": True}, {"granted": False}):
        events.clear()
        response = asyncio.run(invoke(*args, method="PUT", body=body))
        assert response == (200, app_permissions.permissions.status())
        assert response[1]["browserGranted"] is True
        assert response[1]["granted"] is (None if "plugin" in body else body["granted"])
        assert events == (["revoke"] if not body["granted"] else []) + [
            ("capture", "permission-changed"), ("control", "permission-changed"),
        ]
        # An idempotent HTTP repeat reads the very same stored policy.
        http = client.put(path, headers=headers, json=body)
        assert response == (http.status_code, http.json())


def test_consent_checks_origin_schema_and_platform_before_writing(monkeypatch):
    from app.services import app_permissions

    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    monkeypatch.setattr(app_permissions, "native_desktop", lambda: True)
    token = (b"x-momo-token", b"test" * 10)
    content = (b"content-type", b"application/json")
    native = native_operations(lambda: routes(docs=False))
    path = "/api/computer/access/consent"
    args = (native, "computer.consent", path)
    for headers in ([token], [(b"origin", b"https://untrusted.invalid"), token],
                    [(b"origin", b"momo://app"), (b"authorization", b"Bearer " + token[1])]):
        response = asyncio.run(invoke(*args, method="PUT", headers=[content, *headers], body={"granted": True}))
        assert response[0] == 403
    client = TestClient(app)
    for body in ({}, {"granted": None}, {"granted": True, "plugin": "other"}):
        http = client.put(path, headers={"x-momo-token": "test" * 10, "origin": "momo://app"}, json=body)
        assert http.status_code == 422
        assert asyncio.run(invoke(*args, method="PUT", body=body)) == (422, http.json())
    assert asyncio.run(invoke(*args, method="POST", body={"granted": True}))[0] == 405
    monkeypatch.setattr(app_permissions, "native_desktop", lambda: False)
    assert asyncio.run(invoke(*args, method="PUT", body={"granted": True}))[0] == 403
    assert not app_permissions.permissions.file().exists()


def test_withdrawal_cannot_replay_or_ignore_a_cancellation(monkeypatch):
    from app.services import app_permissions
    from app.services.computer import computer

    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "test" * 10)
    monkeypatch.setattr(app_permissions, "native_desktop", lambda: True)
    calls = []

    def failed_stop(reason):
        calls.append(reason)
        raise ValueError("internal details")

    monkeypatch.setattr(computer, "stop", failed_stop)
    native = native_operations(lambda: pytest.fail("Do not replay consent after any side effect"))
    packet = {"type": "request", "id": 1, "method": "PUT", "command": "computer.consent",
              "path": "/api/computer/access/consent", "content-type": "application/json"}
    reply = Reply()
    request = Exchange(reply, packet, b'{"granted":false}')
    request.disconnect()
    asyncio.run(request.run(native))
    assert not reply.frames and not calls and not app_permissions.permissions.file().exists()
    asyncio.run(Exchange(reply, packet, b'{"granted":false}').run(native))
    assert calls == ["permission-changed"]
    assert app_permissions.permissions.status()["granted"] is False
    assert reply.frames == [{"type": "failed", "id": 1}]
    assert not reply.data
