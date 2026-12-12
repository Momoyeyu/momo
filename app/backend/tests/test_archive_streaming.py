"""Portable backup transport uses private staging and holds a single generation."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import io
import json
import sqlite3
from threading import Event
import zipfile

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest
from starlette.requests import ClientDisconnect
import yaml

from app.api import archive as routes
from app.core import db, state
from app.main import app
from app.services import archive


def _backup_with_avatar(*, corrupt=False):
    payload = archive.export_data()
    target = io.BytesIO()
    avatar = b"browser-owned" * 50_000
    with (
        zipfile.ZipFile(io.BytesIO(payload)) as source,
        zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as output,
    ):
        manifest = json.loads(source.read("manifest.json"))
        for name in manifest["files"]:
            output.writestr(name, source.read(name))
        name = "avatars/test.zip"
        output.writestr(name, avatar)
        manifest["files"][name] = {
            "size": len(avatar),
            "sha256": "bad" if corrupt else archive.digest(avatar),
        }
        output.writestr("manifest.json", json.dumps(manifest))
    return target.getvalue()


def test_cross_runtime_routes_stream_the_original_zip_format_without_buffering_entries(monkeypatch):
    state.write_state({"settings": {"general": {"lang": "ja"}}})
    directory = state.DATA_DIR / "tts"
    directory.mkdir()
    audio = b"reference" * 100_000
    (directory / "测试.wav").write_bytes(audio)
    client = TestClient(app)
    response = client.get("/api/data/export")
    assert response.status_code == 200
    assert response.headers["content-type"] == "application/zip"
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["content-disposition"] == 'attachment; filename="momo-data.zip"'
    assert int(response.headers["content-length"]) == len(response.content)
    files = archive.validate(response.content)
    assert set(files) == {"momo.yaml", "momo.db", "tts/测试.wav"}
    assert files["tts/测试.wav"] == audio

    incoming = _backup_with_avatar()
    corrupted = _backup_with_avatar(corrupt=True)
    read = zipfile.ZipFile.read

    def index_only(self, name, *args, **kwargs):
        assert name == "manifest.json", "Media and SQLite entries must be consumed in chunks"
        return read(self, name, *args, **kwargs)

    monkeypatch.setattr(zipfile.ZipFile, "read", index_only)
    state.write_state({"keep": True})
    for route in ("/api/data/validate", "/api/data/import"):
        assert client.post(route, content=corrupted).status_code == 400
        assert state.read_state() == {"keep": True}
    verified = client.post("/api/data/validate", content=incoming)
    assert verified.status_code == 200
    avatar = b"browser-owned" * 50_000
    assert verified.json() == {"ok": True, "verifiedAvatars": [
        {"name": "avatars/test.zip", "size": len(avatar), "sha256": archive.digest(avatar)}
    ]}
    without_models = client.post("/api/data/validate", content=response.content)
    assert without_models.json() == {"ok": True, "verifiedAvatars": []}
    assert state.read_state() == {"keep": True}
    assert client.post("/api/data/import", content=incoming).status_code == 200
    assert state.section("general")["lang"] == "ja"
    assert not (state.DATA_DIR / "avatars").exists()
    assert (directory / "测试.wav").read_bytes() == audio


def test_compression_leaves_writers_free_and_uses_frozen_inputs(monkeypatch, tmp_path):
    state.write_state({"stamp": "before"})
    with db.tx() as c:
        c.execute("INSERT INTO meta(key,value) VALUES('stamp','before')")
    ref = tmp_path / "tts" / "ref.mp3"
    ref.parent.mkdir()
    ref.write_bytes(b"before")
    frozen = Event()
    resume = Event()
    compress = archive._write_archive

    def hold(output, files):
        frozen.set()
        assert resume.wait(10)
        compress(output, files)

    monkeypatch.setattr(archive, "_write_archive", hold)
    with ThreadPoolExecutor(max_workers=1) as pool:
        task = pool.submit(archive.export_data)
        try:
            assert frozen.wait(10)
            assert db._lock.acquire(timeout=1)
            try:
                assert state.configuration_lock.acquire(timeout=1)
                try:
                    with db.tx() as c:
                        c.execute("UPDATE meta SET value='after' WHERE key='stamp'")
                    state.write_state({"stamp": "after"})
                    ref.write_bytes(b"after")
                finally:
                    state.configuration_lock.release()
            finally:
                db._lock.release()
        finally:
            resume.set()
        files = archive.validate(task.result(timeout=10))
    assert files["tts/ref.mp3"] == b"before"
    assert yaml.safe_load(files["momo.yaml"]) == {"stamp": "before"}
    snapshot = tmp_path / "copy.db"
    snapshot.write_bytes(files["momo.db"])
    with closing(sqlite3.connect(snapshot)) as connection:
        assert connection.execute("SELECT value FROM meta WHERE key='stamp'").fetchone()[0] == "before"


@pytest.mark.parametrize("spec", ["2.3", "2.4"])
def test_download_is_closed_when_browser_or_pipe_disconnects(spec):
    response = routes.export_data()

    async def receive():
        return {"type": "http.disconnect"}

    async def send(message):
        if spec == "2.4":
            raise OSError("Client closed")
        await asyncio.sleep(0)

    async def run():
        scope = {"type": "http", "asgi": {"spec_version": spec}}
        if spec == "2.4":
            with pytest.raises(ClientDisconnect):
                await response(scope, receive, send)
        else:
            await response(scope, receive, send)

    asyncio.run(run())
    assert response.stream.closed


def test_partial_and_oversized_requests_close_the_input_without_restoring(monkeypatch):
    opened = []
    temporary = archive.temporary_file

    def capture():
        source = temporary()
        opened.append(source)
        return source

    class Upload:
        async def stream(self):
            yield b"prefix"
            raise ClientDisconnect()

    monkeypatch.setattr(archive, "temporary_file", capture)
    monkeypatch.setattr(archive, "import_data", lambda source: pytest.fail("No incomplete restore"))
    with pytest.raises(ClientDisconnect):
        asyncio.run(routes.import_data(Upload()))
    monkeypatch.setattr(archive, "LIMIT", 3)
    with pytest.raises(HTTPException) as error:
        asyncio.run(routes.import_data(Upload()))
    assert error.value.status_code == 413
    assert len(opened) == 2 and all(stream.closed for stream in opened)


def test_cancelled_upload_waits_for_an_active_profile_swap_before_releasing_its_file(monkeypatch):
    started, release, done = Event(), Event(), Event()
    files = []

    def swap(source):
        files.append(source)
        started.set()
        assert release.wait(5)
        assert not source.closed
        done.set()

    class Upload:
        async def stream(self):
            yield b"test"

    async def run():
        task = asyncio.create_task(routes.import_data(Upload()))
        assert await asyncio.to_thread(started.wait, 5)
        try:
            for _ in range(2):
                task.cancel()
                await asyncio.sleep(0)
                assert not files[0].closed
                assert not task.done()
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    monkeypatch.setattr(archive, "import_data", swap)
    asyncio.run(run())
    assert done.is_set()
    assert files[0].closed


@pytest.mark.parametrize("path", ["tts/./ref.mp3", "tts//ref.mp3", "avatars/../injected.zip"])
def test_noncanonical_paths_never_write_into_the_live_profile(path):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as target:
        target.writestr(path, b"blocked")
        target.writestr("manifest.json", b"{}")
    state.write_state({"preserved": True})
    with pytest.raises(ValueError, match="path"):
        archive.import_data(output.getvalue())
    assert state.read_state() == {"preserved": True}
    assert not (state.DATA_DIR / "tts").exists()


def test_upload_preserves_fragment_order_across_thread_batches():
    chunks = [bytes([i]) for i in range(65)] + [b"x" * (1024 * 1024), b"", b"tail"]

    class Upload:
        async def stream(self):
            for chunk in chunks:
                yield chunk

    def verify(stream):
        stream.seek(0)
        assert stream.read() == b"".join(chunks)

    assert asyncio.run(routes._upload(Upload(), verify)) == {"ok": True}
