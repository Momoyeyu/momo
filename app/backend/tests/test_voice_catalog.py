"""Only release-cleared recordings are eligible for a local audition or speech."""
from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import wave

import httpx
import pytest
from fastapi.testclient import TestClient

from app.core import state
from app.main import app
from app.services import preferences_tools, tts, voice_catalog

CUSTOM = "保留 momo 🗝️ 的原始逐字稿。"
TEST_URL = "https://provider.test"


def wav(sample, seconds=3, rate=16000, channels=1):
    out = io.BytesIO()
    with wave.open(out, "wb") as audio:
        audio.setparams((channels, 2, rate, 0, "NONE", "none"))
        audio.writeframes(sample * int(seconds * rate) * channels)
    return out.getvalue()


def entry(root, key, sample):
    (root / (key + ".wav")).write_bytes(sample)
    (root / (key + ".license.txt")).write_text("Generated test PCM. No speaker.", encoding="utf-8")
    return {
        "id": key,
        "names": {"zh": "示例 " + key, "en": "Sample " + key, "ja": "サンプル " + key},
        "language": "ja",
        "transcript": "momo はここだよ！",
        "sha256": hashlib.sha256(sample).hexdigest(),
        "allowRedistribution": True,
        "allowReferenceSynthesis": True,
    }


def write(root, data):
    (root / "manifest.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


@pytest.fixture
def library(tmp_path, tmp_path_factory, monkeypatch):
    root = tmp_path_factory.mktemp("shipped")
    data = {
        "voices": [entry(root, "alpha", wav(b"ab")), entry(root, "beta", wav(b"xy", rate=32000))],
        "portraits": {"momo-k1": "alpha", "momo-k2": "beta"},
    }
    write(root, data)
    monkeypatch.setattr(voice_catalog, "ROOT", root)
    monkeypatch.setattr(tts, "REF_DIR", tmp_path / "tts")
    return root, data


def configure(**kwargs):
    cfg = state.section("tts")
    cfg.update(url=TEST_URL, indexUrl=TEST_URL, **kwargs)
    state.patch_state({"tts": cfg})
    return cfg


def test_audition_reads_only_manifest_pcm_without_loading_private_data(library, monkeypatch):
    root, _ = library
    tts.save_ref("private.wav", b"unrelated")
    state_before = state.export_yaml()
    (root / "stray.wav").write_bytes(wav(b"zz"))
    client = TestClient(app)
    monkeypatch.setattr(tts, "_cfg", lambda: pytest.fail("local preview must not inspect player settings"))
    monkeypatch.setattr(tts, "discover", lambda *a: pytest.fail("preview contacted a TTS service"))
    catalog = client.get("/api/tts/voices")
    assert catalog.status_code == 200
    assert [item["id"] for item in catalog.json()["voices"]] == ["alpha", "beta"]
    assert not {"private.wav", "transcript", "sha256", "path"}.intersection(catalog.text.split('"'))
    for key, rate, value in (("alpha", 16000, b"ab"), ("beta", 32000, b"xy")):
        response = client.get("/api/tts/voices/" + key)
        assert response.headers["content-type"] == "audio/pcm"
        assert response.headers["x-sample-rate"] == str(rate)
        assert response.content == value * (3 * rate)
    for invalid in ("private.wav", "private", "stray", "manifest.json", "custom", "alpha.wav", "..%2Fprivate"):
        assert client.get("/api/tts/voices/" + invalid).status_code == 404
    assert state.export_yaml() == state_before
    assert {f.name for f in voice_catalog.release_files(root)} == {
        "manifest.json", "alpha.wav", "beta.wav", "alpha.license.txt", "beta.license.txt",
    }


@pytest.mark.parametrize("bad", ["duplicate", "hash", "license", "distribution", "synthesis", "transcript",
    "stereo", "empty", "short", "long", "rate", "symlink", "path", "width", "truncated", "name", "language", "reserved"])
def test_catalog_fails_closed_per_recording_and_before_packaging(library, bad):
    root, data = library
    item = data["voices"][0]
    file = root / "alpha.wav"
    if bad == "duplicate":
        data["voices"].append(dict(item))
    elif bad == "hash":
        item["sha256"] = "f" * 64
    elif bad == "license":
        (root / "alpha.license.txt").unlink()
    elif bad == "distribution":
        item["allowRedistribution"] = False
    elif bad == "synthesis":
        item["allowReferenceSynthesis"] = "true"
    elif bad == "transcript":
        item["transcript"] = " "
    elif bad == "name":
        del item["names"]["en"]
    elif bad == "language":
        item["language"] = "auto"
    elif bad == "path":
        item["id"] = "../alpha"
    elif bad == "reserved":
        item["id"] = "follow"
    elif bad == "symlink":
        other = file.rename(root / "other.wav")
        file.symlink_to(other)
    else:
        tape = {"stereo": wav(b"ab", channels=2), "empty": wav(bytes(2)), "short": wav(b"ab", 2.95),
                "long": wav(b"ab", 10.2), "rate": wav(b"ab", rate=8000), "width": b"broken",
                "truncated": wav(b"ab")[:-2]}[bad]
        file.write_bytes(tape)
        item["sha256"] = hashlib.sha256(tape).hexdigest()
    write(root, data)
    result = voice_catalog.catalog()
    assert list(result.voices) == ["beta"]
    assert result.portraits == {"momo-k2": "beta"}
    with pytest.raises((OSError, ValueError, wave.Error, EOFError)):
        voice_catalog.release_files(root)


def test_no_silent_private_fallback_after_missing_or_corrupt_voice(library):
    root, data = library
    tts.save_ref("alpha.wav", wav(b"vv"))
    configure(voiceChoice="alpha", prompt=CUSTOM)
    assert tts.reference(tts._cfg()).path == root / "alpha.wav"
    (root / "alpha.wav").write_bytes(b"truncated")
    assert tts.reference(tts._cfg()) is None
    assert not asyncio.run(tts.status())["configured"]
    with pytest.raises(tts.TtsError, match="speech.reference_missing"):
        asyncio.run(tts.synthesize("Test", "en"))
    (root / "manifest.json").write_text("{")
    assert not voice_catalog.catalog().voices
    assert not preferences_tools._audio(state.load())["voice"]["configured"]
    configure(voiceChoice="custom")
    assert tts.reference(tts._cfg()).path.read_bytes() == wav(b"vv")
    assert state.section("tts")["prompt"] == CUSTOM


@pytest.mark.parametrize("stored", [None, "follow", "custom", "alpha", "retired"])
@pytest.mark.parametrize("portrait", ["momo-k1", "momo-k2"])
@pytest.mark.parametrize("imported", [False, True])
def test_selection_matrix_keeps_the_saved_recording(library, stored, portrait, imported):
    root, _ = library
    if imported:
        tts.REF_DIR.mkdir()
        (tts.REF_DIR / "mine.wav").write_bytes(wav(b"zz"))
    cfg = configure(voice="mine.wav" if imported else "", prompt=CUSTOM if imported else "",
                    **({"voiceChoice": stored} if stored is not None else {}))
    state.patch_state({"avatarId": portrait})
    actual = tts.reference(tts._cfg())
    mode = stored or ("custom" if imported else "follow")
    if mode == "custom" and imported:
        assert actual.path == tts.REF_DIR / "mine.wav" and actual.transcript == CUSTOM
    elif mode == "follow" or mode == "alpha":
        expect = "beta" if mode == "follow" and portrait == "momo-k2" else "alpha"
        assert actual.path == root / (expect + ".wav")
        assert actual.transcript == "momo はここだよ！"
    else:
        assert actual is None
    assert state.section("tts") == cfg
    assert preferences_tools._audio(state.load())["voice"]["configured"] == bool(actual)


def test_prompt_only_legacy_save_and_explicit_import(library):
    root, _ = library
    configure(prompt=CUSTOM)
    assert tts.reference(tts._cfg()) is None
    configure(voiceChoice="follow")
    assert tts.reference(tts._cfg()).path == root / "alpha.wav"
    tts.save_ref("mine.wav", b"replacement")
    assert state.section("tts")["voiceChoice"] == "follow"
    assert tts.reference(tts._cfg()).path == root / "alpha.wav"
    configure(voiceChoice="custom")
    assert tts.reference(tts._cfg()) == tts.Reference(
        tts.REF_DIR / "mine.wav", CUSTOM, digest=hashlib.sha256(b"replacement").hexdigest(),
    )


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("engine", ["index-tts", "gpt-sovits"])
def test_both_providers_receive_the_selected_source_and_verbatim_prompt(library, engine, legacy, monkeypatch):
    root, data = library
    tts.save_ref("alpha.wav", b"must never be sent")
    configure(engine=engine, voiceChoice="follow", prompt=CUSTOM)
    requests = []

    def respond(request):
        path = request.url.path
        if path == "/v1/capabilities":
            if legacy:
                return httpx.Response(404)
            return httpx.Response(200, json={"protocol": "momo-tts/v1",
                "engine": "index" if engine == "index-tts" else "gpt", "ready": True})
        body = json.loads(request.content)
        requests.append((path, body))
        if path == "/v1/references":
            return httpx.Response(201, json={"reference_id": "sample-id"})
        if path == "/v1/speech":
            return httpx.Response(200, content=b"ab" * 160, headers={"Content-Type": "audio/pcm",
                "X-Momo-Protocol": "momo-tts/v1", "X-Sample-Rate": "16000"})
        assert path in ("/tts", "/v1/audio/speech")
        return httpx.Response(200, content=wav(b"ab", seconds=.01))

    original = httpx.AsyncClient
    monkeypatch.setattr(tts.httpx, "AsyncClient", lambda **kw: original(transport=httpx.MockTransport(respond), **kw))
    response = TestClient(app).post("/api/tts/speech", json={"input": "momo——等等！", "lang": "zh"})
    assert response.status_code == 200 and response.content == b"ab" * 160
    raw = base64.b64encode((root / "alpha.wav").read_bytes()).decode()
    sent = requests[0][1]
    if legacy:
        assert sent.get("input", sent.get("text")) == "momo，等等！"
        if engine == "index-tts":
            assert sent["reference_audio"] == raw and "prompt_text" not in sent
        else:
            assert sent["ref_audio"] == raw and sent["prompt_lang"] == "ja"
            assert sent["prompt_text"] == data["voices"][0]["transcript"]
    else:
        assert sent["audio_base64"] == raw and sent["language"] == "ja"
        assert sent.get("transcript") == (data["voices"][0]["transcript"] if engine == "gpt-sovits" else None)
        assert requests[1][1]["language"] == "zh"
        assert requests[1][1]["text"] == "momo，等等！"
    assert CUSTOM not in str(requests)


def test_portable_archive_keeps_the_original_import_while_following_a_portrait(library):
    from app.services import archive

    original = wav(b"cx")
    tts.save_ref("original.wav", original)
    config = configure(voiceChoice="follow", prompt=CUSTOM)
    state.patch_state({"avatarId": "momo-k2"})
    client = TestClient(app)
    package = client.get("/api/data/export")
    assert package.status_code == 200
    files = archive.validate(package.content)
    assert set(files) == {"momo.yaml", "momo.db", "tts/original.wav"}
    assert files["tts/original.wav"] == original
    tts.save_ref("changed.wav", wav(b"yy"))
    assert client.post("/api/data/import", content=package.content).status_code == 200
    assert state.section("tts") == config
    assert (tts.REF_DIR / "original.wav").read_bytes() == original
    assert tts.reference(tts._cfg()).path == library[0] / "beta.wav"
    configure(voiceChoice="custom")
    assert tts.reference(tts._cfg()).transcript == CUSTOM


@pytest.mark.parametrize("lang,text,spoken,expected", [
    ("auto", "Hello, momo!", "ja", "en"), ("auto", "今天睡得香吗？", "en", "zh"),
    ("auto", "momo はどう？", "zh", "ja"), ("ja", "明日", "zh", "ja"), ("auto", "", "zh", "zh"),
])
def test_legacy_prompt_language_is_independent_of_output(library, lang, text, spoken, expected):
    ref = tts.Reference(library[0] / "alpha.wav", text, lang)
    assert ref.prompt_language(spoken) == expected
    assert ref.transcript == text


def test_asset_changed_after_discovery_is_rejected_before_upload(library):
    root, _ = library
    configure(voiceChoice="alpha", prompt=CUSTOM)
    ref = tts.reference(tts._cfg())
    (root / "alpha.wav").write_bytes(wav(b"pp"))
    with pytest.raises(tts.TtsError, match="speech.reference_missing"):
        asyncio.run(ref.encoded())
    assert CUSTOM not in repr(ref)


def test_desktop_read_chunks_pcm_without_authenticating_a_speech_service(library):
    from app.adapters.desktop import Exchange
    from app.api.application import routes

    root, data = library
    audio = wav(b"mn", 10, 48000)
    data["voices"] = [entry(root, "first", audio)]
    data["portraits"] = {"momo-k1": "first"}
    write(root, data)

    async def run():
        frames = []

        class Pipe:
            def send(self, header, body=b""):
                frames.append((header, body))
                if not header.get("end"):
                    exchange.receive_frame({"type": "pull"}, b"")

        exchange = Exchange(Pipe(), {"type": "request", "id": 7, "method": "GET",
            "command": "speech.sample", "path": "/api/tts/voices/first"}, b"")
        await asyncio.wait_for(exchange.run(routes()), 5)
        assert frames[0][0]["status"] == 200
        assert frames[0][0]["headers"]["x-sample-rate"] == "48000"
        assert len(frames) > 1 and frames[-1][0]["end"]
        assert b"".join(body for _, body in frames) == b"mn" * 480000

    asyncio.run(run())


@pytest.mark.parametrize("selection", ["custom", "follow", "alpha", "missing"])
def test_silent_caption_never_selects_or_registers_a_reference(library, selection, monkeypatch):
    tts.save_ref("my.wav", wav(b"cd"))
    configure(voiceChoice=selection, prompt=CUSTOM)
    monkeypatch.setattr(tts, "reference", lambda cfg: pytest.fail("silent caption read a reference"))
    monkeypatch.setattr(tts, "discover", lambda *args: pytest.fail("silent caption contacted provider"))
    response = TestClient(app).post("/api/tts/speech", json={"input": "……✨", "lang": "zh"})
    assert response.status_code == 204 and response.content == b""
    assert "x-sample-rate" not in response.headers


@pytest.mark.parametrize(
    "portrait,voice_id,words",
    [
        ("momo-k1", "k1-s08", "別に、待ってないけど。…ほんとだよ？おかえり。"),
        ("momo-k2", "k2-u02", "やった！ね、もう一回だけ。ねっ、いいでしょ？"),
    ],
)
def test_shipped_voices_match_the_local_preview_and_both_engines(portrait, voice_id, words, monkeypatch):
    """Use the reviewed release files, with no real service or personal recording."""
    library = voice_catalog.catalog(strict=True)
    preset = library.resolve("follow", portrait)
    assert preset and preset.id == voice_id
    assert preset.language == "ja" and preset.transcript == words
    assert {preset.path, preset.notice} <= set(voice_catalog.release_files())
    assert len({p.digest for p in library.voices.values()}) == len(library.voices)
    monkeypatch.setattr(tts, "discover", lambda *a: pytest.fail("local sample contacted a provider"))
    client = TestClient(app)
    assert client.get("/api/tts/voices").json()["portraits"][portrait] == voice_id
    sample = client.get("/api/tts/voices/" + voice_id)
    assert sample.status_code == 200
    assert sample.headers["x-sample-rate"] == "48000"
    assert sample.headers["cache-control"] == "no-store"
    for engine in ("gpt-sovits", "index-tts"):
        cfg = tts._resolve({"engine": engine}, portrait)
        ref = tts.reference(cfg)
        assert ref and ref.language == "ja"
        assert ref.transcript == (words if engine == "gpt-sovits" else "")
        data = base64.b64decode(asyncio.run(ref.encoded()), validate=True)
        assert hashlib.sha256(data).hexdigest() == preset.digest
        with wave.open(io.BytesIO(data)) as wav:
            assert wav.getframerate() == 48000
            assert sample.content == wav.readframes(wav.getnframes())
        fixed = {"engine": engine, "voiceChoice": voice_id, "voice": "private.wav", "prompt": CUSTOM}
        other = "momo-k2" if portrait == "momo-k1" else "momo-k1"
        assert tts.reference(tts._resolve(fixed, other)) == ref
        assert tts._resolve({"engine": engine, "voice": "private.wav"}, portrait).get("voiceChoice") is None
