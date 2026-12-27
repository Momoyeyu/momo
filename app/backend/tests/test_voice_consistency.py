"""Reference selection must survive out-of-order requests without leaking player recordings."""
import asyncio
import base64
import hashlib
import json
from pathlib import Path

import httpx
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from app.api.tts import upload_ref
from app.core import state
from app.main import app
from app.services import tts
from app.services.tts_protocol import Reference

OLD = b"private fixture"
NEW = b"changed fixture"
OLD_SCRIPT = "  momo，原始逐字稿。  "
NAME = "reference.wav"


@pytest.fixture
def recording(tmp_path, monkeypatch):
    monkeypatch.setattr(tts, "REF_DIR", tmp_path / "tts")
    tts.save_ref(NAME, OLD)
    cfg = state.section("tts")
    cfg.update(prompt=OLD_SCRIPT, voiceChoice="custom", url="https://first.invalid", indexUrl="https://second.invalid")
    state.patch_state({"tts": cfg})
    return tts.REF_DIR / NAME


def edit(**values):
    state.patch_state({"tts": {**state.section("tts"), **values}})


def selection():
    return {"engine": "gpt-sovits", "choice": "custom", "referenceVersion": hashlib.sha256(OLD).hexdigest()}


def fake_service(monkeypatch, handler):
    client = httpx.AsyncClient
    monkeypatch.setattr(tts.httpx, "AsyncClient", lambda **options: client(
        **{"transport": httpx.MockTransport(handler), **options},
    ))


@pytest.mark.parametrize("change", [
    {"choice": "follow", "portrait": "momo-k1", "preset": "alpha"},
    {"choice": "other", "preset": "other"}, {"referenceVersion": "0" * 64},
    {"engine": "index-tts"}, {"portrait": "momo-k2"}, {"referenceVersion": None},
])
def test_wrong_voice_never_reaches_service(recording, change, monkeypatch):
    fake_service(monkeypatch, lambda _: pytest.fail("Provider received a stale request"))
    result = TestClient(app).post("/api/tts/speech", headers={"If-Match": str(state.revision())},
                                  json={"input": "晚安。", "expectedVoice": {**selection(), **change}})
    assert result.status_code == 409 and result.json() == {"detail": "speech.cancelled"}


def test_previous_profile_is_rejected_before_any_read_or_write(recording, monkeypatch):
    rev = state.revision()
    edit(url="https://changed.invalid")
    old = {"If-Match": f'"{rev}"'}
    fake_service(monkeypatch, lambda _: pytest.fail("Uncommitted state reached a provider"))
    client = TestClient(app)
    res = client.post("/api/tts/speech", headers=old, json={"input":"Hi", "expectedVoice":selection()})
    assert res.status_code == 409
    assert client.post("/api/tts/ref", headers=old, files={"file":(NAME, NEW)}).status_code == 409
    assert recording.read_bytes() == OLD
    assert client.post("/api/tts/speech", headers=old, json={"input":"……✨"}).status_code == 204
    assert client.post("/api/tts/ref", headers={"If-Match":"invalid"}, files={"file":(NAME, NEW)}).status_code == 400


@pytest.mark.parametrize("restore", [False, True])
@pytest.mark.parametrize("header", [False, True])
def test_slow_file_read_cannot_commit_across_voice_change_or_restore(recording, restore, header):
    initial = state.revision()

    class Delayed:
        filename = NAME

        async def read(self, limit):
            if restore:
                state.close_settings()  # Same YAML contents, different profile directory.
                recording.write_bytes(b"restored")
            else:
                edit(voiceChoice="follow")
            return NEW

    with pytest.raises(HTTPException) as caught:
        asyncio.run(upload_ref(Delayed(), str(initial) if header else None))
    assert caught.value.status_code == 409
    assert recording.read_bytes() == (b"restored" if restore else OLD)
    assert state.section("tts")["voiceChoice"] == ("custom" if restore else "follow")
    assert state.section("tts")["prompt"] == OLD_SCRIPT


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("engine", ["index-tts", "gpt-sovits"])
@pytest.mark.parametrize("swap", ["upload", "restore", "select", "in-place", "endpoint"])
def test_replacement_during_discovery_cannot_reach_old_endpoint(recording, legacy, engine, swap, monkeypatch):
    edit(engine=engine)
    if swap in ("restore", "in-place"):
        cfg = state.section("tts")
        del cfg["referenceVersion"]  # Legacy profiles may only have a filename.
        state.patch_state({"tts": cfg})
    seen = []

    def provider(req):
        seen.append(req.url.path)
        if req.url.path != "/v1/capabilities":
            pytest.fail("Unexpected provider write")
        if swap == "upload":
            tts.save_ref(NAME, NEW)
        elif swap == "restore":
            state.close_settings()
            other = recording.with_suffix(".tmp")
            other.write_bytes(NEW)
            other.replace(recording)
        elif swap == "in-place":
            recording.write_bytes(NEW)
        elif swap == "endpoint":
            edit(url="https://changed.invalid", indexUrl="https://changed.invalid")
        else:
            edit(voiceChoice="follow")
        if legacy:
            return httpx.Response(404)
        return httpx.Response(200, json={"protocol": "momo-tts/v1", "engine": "index" if engine == "index-tts" else "gpt"})

    fake_service(monkeypatch, provider)
    with pytest.raises(tts.TtsError, match=r"speech\.(reference_missing|cancelled)"):
        asyncio.run(tts.synthesize("你好。", "zh"))
    assert seen == ["/v1/capabilities"]


def test_reregister_never_replaces_a_missing_reference_with_new_private_bytes(recording, monkeypatch):
    uploads, spoken = [], []

    def provider(req):
        if req.url.path == "/v1/capabilities":
            return httpx.Response(200, json={"protocol":"momo-tts/v1","engine":"gpt"})
        data = json.loads(req.content)
        if req.url.path == "/v1/references":
            uploads.append(data)
            return httpx.Response(200, json={"reference_id":"opaque"})
        assert req.url.path == "/v1/speech"
        spoken.append(data)
        tts.save_ref(NAME, NEW)
        return httpx.Response(404, json={"error":{"code":"reference_missing"}})

    fake_service(monkeypatch, provider)
    result = TestClient(app).post("/api/tts/speech", headers={"If-Match": str(state.revision())},
                                  json={"input":"晚安。","expectedVoice":selection()})
    assert result.status_code == 503
    assert len(uploads) == len(spoken) == 1
    assert base64.b64decode(uploads[0]["audio_base64"]) == OLD
    assert uploads[0]["transcript"] == OLD_SCRIPT
    assert "expectedVoice" not in spoken[0] and "referenceVersion" not in uploads[0]


def test_reading_must_use_the_original_file_descriptor(recording, monkeypatch):
    ref = Reference(recording, OLD_SCRIPT)
    original = Path.open
    def swapped(path, *args, **kwargs):
        if path == recording:
            other = path.with_suffix(".tmp")
            other.write_bytes(NEW)
            other.replace(path)
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", swapped)
    with pytest.raises(tts.TtsError, match="speech.reference_missing"):
        asyncio.run(ref.encoded())


def test_changed_digest_with_same_filename_is_not_accepted(recording):
    recording.write_bytes(NEW)
    ref = tts.reference(tts._cfg())
    with pytest.raises(tts.TtsError, match="speech.reference_missing"):
        asyncio.run(ref.encoded())


@pytest.mark.parametrize("mode", ["ref", "speech"])
def test_legacy_streams_pin_the_initial_revision_before_body_parsing(recording, mode, monkeypatch):
    fake_service(monkeypatch, lambda _: pytest.fail("Old speech must not reach the replacement provider"))

    async def run():
        if mode == "ref":
            content_type = "multipart/form-data; boundary=fake"
            data = (b'--fake\r\nContent-Disposition: form-data; name="file"; filename="old.wav"\r\n'
                    b'Content-Type: audio/wav\r\n\r\nold-wave\r\n--fake--\r\n')
        else:
            content_type = "application/json"
            data = b'{"input":"previous sentence","lang":"en"}'

        async def chunks():
            yield data[:-9]
            tts.save_ref("replacement.wav", NEW)
            edit(url="https://other.invalid")
            yield data[-9:]

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture") as client:
            res = await client.post("/api/tts/" + mode, headers={"content-type":content_type}, content=chunks())
            assert res.status_code == 409
            assert state.section("tts")["voice"] == "replacement.wav"
            assert (tts.REF_DIR / "replacement.wav").read_bytes() == NEW
            assert not (tts.REF_DIR / "old.wav").exists()

    asyncio.run(run())


@pytest.mark.parametrize("engine", ["gpt-sovits", "index-tts"])
@pytest.mark.parametrize("legacy", [False, True])
def test_first_frame_from_a_retired_voice_cannot_start_playback(recording, monkeypatch, engine, legacy):
    import io
    import wave

    edit(engine=engine)
    def provider(req):
        if req.url.path == "/v1/capabilities":
            if legacy:
                return httpx.Response(404)
            return httpx.Response(200, json={"protocol":"momo-tts/v1","engine":"index" if engine == "index-tts" else "gpt"})
        if req.url.path == "/v1/references":
            return httpx.Response(200, json={"reference_id":"one"})
        if req.method == "DELETE":
            return httpx.Response(204)
        edit(voiceChoice="follow")
        if not legacy:
            return httpx.Response(200, headers={"content-type":"audio/pcm","x-sample-rate":"24000",
                                                 "x-momo-protocol":"momo-tts/v1"}, content=b"ab" * 10)
        data = io.BytesIO()
        with wave.open(data, "wb") as stream:
            stream.setparams((1,2,24000,0,"NONE","none"))
            stream.writeframes(b"ab" * 10)
        return httpx.Response(200, content=data.getvalue())

    fake_service(monkeypatch,provider)
    res = TestClient(app).post("/api/tts/speech",json={"input":"晚安。","expectedVoice":{**selection(),"engine":engine}})
    assert res.status_code == 503
    assert res.json() == {"detail":"speech.cancelled"}


def test_import_drops_previous_profile_registrations_even_at_the_same_url(recording, monkeypatch):
    from app.api import archive as transfer
    from app.services.tts_protocol import Registration, connection

    class Upload:
        async def stream(self):
            yield b"synthetic-backup"

    async def run():
        target = tts.provider(tts._cfg())
        before = connection(target)
        before.registration = Registration(("clip", OLD_SCRIPT), "private-id")
        monkeypatch.setattr(transfer, "_restore", lambda _: None)
        await transfer.import_data(Upload())
        assert connection(target) is not before
        assert connection(target).registration is None

    asyncio.run(run())
