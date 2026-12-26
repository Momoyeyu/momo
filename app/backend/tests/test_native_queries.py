"""Contract equivalence for the read paths used before the first window paints."""

import asyncio
import json
import os
from pathlib import Path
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


async def read(application, command, url, *, untrusted=False):
    reply = Reply()
    path, _, query = url.partition("?")
    exchange = Exchange(
        reply,
        {"type": "request", "id": 1, "method": "GET", "path": path, "command": command, "query": query},
        b"",
    )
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
    assert asyncio.run(read(native, command, url)) == (expected.status_code, expected.json())
    assert asyncio.run(read(native, command, url, untrusted=True))[0] == 403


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
            read(native, "mods.list", "/api/mods"),
            read(native, "intro.snapshot", "/api/intro"),
        )
        assert catalog == (200, {"mods": [], "unavailable": ["momo.qq"]})
        assert initial[0] == 200 and initial[1]["phase"] == "setup"
        assert await read(native, "intro.snapshot", "/api/intro") == initial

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
                read(application, "conversation.history", "/api/life/history?limit=wrong")
                for _ in range(6)
            ]
        )
        assert all(status == 422 for status, _ in results)
        assert len(factories) == 1
        status, _ = await read(application, "conversation.history", "/api/life/history?before=2&limit=3")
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
