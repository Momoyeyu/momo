"""TTS 代理：状态与合成端点（上游用 stub，不依赖真实 GPT-SoVITS）。

真上游联调在 e2e / 手工验证里做；这里守住协议形状与错误映射。
"""
from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services import tts


class _FakeStream:
    def __init__(self, sr: int = 32000, body: bytes = b"\x01\x02" * 100) -> None:
        self.sr = sr
        self.body = body

    async def synthesize(self, text: str, lang: str | None = None):
        async def gen():
            yield self.body

        return self.sr, gen()


def test_status_shape():
    body = TestClient(app).get("/api/tts/status").json()
    assert body["engine"] == "gpt-sovits"
    assert {"configured", "reachable", "detail"} <= set(body)


def test_speech_streams_pcm_with_sample_rate(monkeypatch):
    fake = _FakeStream(sr=48000)

    async def synthesize(text, lang=None, *, expected_revision):
        assert isinstance(expected_revision, int)
        return await fake.synthesize(text, lang)

    monkeypatch.setattr(tts, "synthesize", synthesize)
    c = TestClient(app)
    r = c.post("/api/tts/speech", json={"input": "你好", "lang": "zh"})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("audio/pcm")
    assert r.headers["x-sample-rate"] == "48000"
    assert r.content == fake.body


def test_speech_reports_unconfigured(monkeypatch):
    async def boom(text, lang=None, *, expected_revision):
        assert isinstance(expected_revision, int)
        raise tts.TtsError("未上传参考音频")

    monkeypatch.setattr(tts, "synthesize", boom)
    r = TestClient(app).post("/api/tts/speech", json={"input": "你好"})
    assert r.status_code == 503
    assert "参考音频" in r.json()["detail"]


def test_speech_rejects_empty_input():
    r = TestClient(app).post("/api/tts/speech", json={"input": "  "})
    assert r.status_code == 400


def test_upload_ref_overwrites(tmp_path, monkeypatch):
    """上传参考音频：写进 data/tts，重复上传覆盖同前缀文件。"""
    monkeypatch.setattr(tts, "REF_DIR", tmp_path)
    c = TestClient(app)
    r1 = c.post(
        "/api/tts/ref",
        files={"file": ("a.wav", b"RIFF....WAVEfmt ", "audio/wav")},
    )
    assert r1.status_code == 200 and r1.json()["name"] == "a.wav"
    assert (tmp_path / "a.wav").read_bytes().startswith(b"RIFF")

    r2 = c.post(
        "/api/tts/ref",
        files={"file": ("b.mp3", b"ID3fake-mp3", "audio/mpeg")},
    )
    assert r2.status_code == 200 and r2.json()["name"] == "b.mp3"
    assert not (tmp_path / "a.wav").exists()  # 旧文件被清掉（单槽语义）
    assert (tmp_path / "b.mp3").exists()


def test_upload_ref_rejects_bad_type(tmp_path, monkeypatch):
    monkeypatch.setattr(tts, "REF_DIR", tmp_path)
    r = TestClient(app).post(
        "/api/tts/ref", files={"file": ("x.txt", b"hello", "text/plain")}
    )
    assert r.status_code == 400


def test_payload_uses_base64_ref_audio(tmp_path, monkeypatch):
    """合成请求带 ref_audio(base64)，不再依赖服务端路径。"""
    import base64 as b64

    monkeypatch.setattr(tts, "REF_DIR", tmp_path)
    (tmp_path / "ref.wav").write_bytes(b"RIFFxxxx")
    monkeypatch.setattr(
        tts,
        "_cfg",
        lambda: {
            "url": "http://tts.invalid",
            "key": "",
            "voice": "ref.wav",
            "prompt": "参考文本",
        },
    )
    captured = {}

    import asyncio
    import json

    def upstream(request):
        if request.url.path == "/v1/capabilities":
            return tts.httpx.Response(404)
        captured.update(url=str(request.url), json=json.loads(request.content))
        return tts.httpx.Response(503)

    original = tts.httpx.AsyncClient
    monkeypatch.setattr(tts.httpx, "AsyncClient", lambda **kwargs: original(
        transport=tts.httpx.MockTransport(upstream), **kwargs,
    ))
    with pytest.raises(tts.TtsError):
        asyncio.run(tts.synthesize("你好", "zh"))
    assert captured["url"] == "http://tts.invalid/tts"
    payload = captured["json"]
    assert "ref_audio_path" not in payload
    assert b64.b64decode(payload["ref_audio"]) == b"RIFFxxxx"
    assert payload["prompt_text"] == "参考文本"


@pytest.mark.parametrize("valid_wav", [True, False])
def test_index_tts_uses_its_own_endpoint_and_preserves_pcm(tmp_path, monkeypatch, valid_wav):
    import base64
    import io
    import json
    import wave

    import httpx

    sample = b"\x01\x02" * 100
    wav = io.BytesIO()
    with wave.open(wav, "wb") as audio:
        audio.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
        audio.writeframes(sample)
    monkeypatch.setattr(tts, "REF_DIR", tmp_path)
    (tmp_path / "ref.wav").write_bytes(b"reference")
    monkeypatch.setattr(tts, "_cfg", lambda: {
        "engine": "index-tts", "indexUrl": "http://index.invalid/", "indexKey": "index-secret",
        "url": "http://gpt.invalid", "key": "gpt-secret", "voice": "ref.wav",
    })

    def upstream(request):
        if request.url.path == "/v1/capabilities":
            return httpx.Response(404)
        assert str(request.url) == "http://index.invalid/v1/audio/speech"
        assert request.headers["Authorization"] == "Bearer index-secret"
        assert json.loads(request.content) == {
            "input": "こんばんは", "language": "ja", "reference_name": "ref.wav",
            "reference_audio": base64.b64encode(b"reference").decode("ascii"),
        }
        return httpx.Response(200, content=wav.getvalue() if valid_wav else wav.getvalue()[:-10])

    original = httpx.AsyncClient
    monkeypatch.setattr(tts.httpx, "AsyncClient", lambda **kwargs: original(
        transport=httpx.MockTransport(upstream), **kwargs,
    ))
    result = TestClient(app).post("/api/tts/speech", json={"input": "こんばんは", "lang": "ja"})
    if valid_wav:
        assert result.status_code == 200
        assert result.headers["X-Sample-Rate"] == "22050"
        assert result.content == sample
    else:
        assert result.status_code == 503


def test_reference_change_preserves_files_and_configuration_if_storage_fails(tmp_path, monkeypatch):
    from app.core import state

    monkeypatch.setattr(tts, "REF_DIR", tmp_path / "tts")
    tts.save_ref("original.mp3", b"original")
    before = state.read_state()

    def disk_full(changes):
        assert changes.keys() == {"tts"}
        raise OSError("disk full")

    monkeypatch.setattr(state, "patch_state", disk_full)
    for name in ("original.mp3", "alternate.mp3"):
        with pytest.raises(OSError, match="disk full"):
            tts.save_ref(name, b"new")
        assert state.read_state() == before
        assert (tts.REF_DIR / "original.mp3").read_bytes() == b"original"
        assert sorted(item.name for item in tts.REF_DIR.iterdir()) == ["original.mp3"]


def _wav_chunk(tag: bytes, body: bytes) -> bytes:
    return tag + len(body).to_bytes(4, "little") + body + b"\0" * (len(body) % 2)


def _voice_wav(pcm: bytes, *, rate=32000, channels=1, encoding=1, size=None) -> bytes:
    import struct

    fmt = struct.pack("<HHIIHH", encoding, channels, rate, rate * channels * 2, channels * 2, 16)
    if encoding == 0xFFFE:
        fmt += struct.pack("<HHI", 22, 16, 4) + bytes.fromhex("0100000000001000800000aa00389b71")
    chunks = _wav_chunk(b"JUNK", b"odd") + _wav_chunk(b"fmt ", fmt) + _wav_chunk(b"LIST", b"INFO")
    length = len(pcm) if size is None else size
    return b"RIFF" + struct.pack("<I", len(chunks) + len(pcm) + 12) + b"WAVE" + chunks + b"data" + struct.pack("<I", length) + pcm


def _mock_gpt_stream(tmp_path, monkeypatch, blocks):
    import httpx

    (tmp_path / "ref.wav").write_bytes(b"reference")
    monkeypatch.setattr(tts, "REF_DIR", tmp_path)
    monkeypatch.setattr(tts, "_cfg", lambda: {"url": "http://gpt.invalid", "voice": "ref.wav"})

    class Stream(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self):
            for block in blocks:
                yield block

        async def aclose(self):
            self.closed = True

    stream = Stream()
    original = httpx.AsyncClient
    transport = httpx.MockTransport(lambda request:
        httpx.Response(404) if request.method == "GET" else httpx.Response(200, stream=stream)
    )
    monkeypatch.setattr(tts.httpx, "AsyncClient", lambda **kwargs: original(transport=transport, **kwargs))
    return stream


@pytest.mark.parametrize("size", [None, 0, 0xFFFFFFFF])
@pytest.mark.parametrize("encoding", [1, 0xFFFE])
def test_gpt_extracts_only_pcm_across_split_wav_chunks(tmp_path, monkeypatch, size, encoding):
    pcm = bytes(range(256))
    packet = _voice_wav(pcm, encoding=encoding, rate=44100, size=size)
    if size is None:
        packet += _wav_chunk(b"LIST", b"not audio")
    stream = _mock_gpt_stream(tmp_path, monkeypatch, (packet[i:i + 3] for i in range(0, len(packet), 3)))
    response = TestClient(app).post("/api/tts/speech", json={"input": "test"})
    assert response.status_code == 200
    assert response.headers["X-Sample-Rate"] == "44100"
    assert response.content == pcm
    assert stream.closed


@pytest.mark.parametrize("packet", [
    b'{"error":"invalid audio"}' * 4, _voice_wav(b""), _voice_wav(b"x"),
    _voice_wav(b"1234", channels=2), _voice_wav(b"1234", encoding=3),
    _voice_wav(b"1234", rate=0), _voice_wav(b"1234")[:40],
    b"RIFF....WAVEJUNK\xff\xff\xff\xff",
])
def test_gpt_rejects_non_audio_before_playback(tmp_path, monkeypatch, packet):
    stream = _mock_gpt_stream(tmp_path, monkeypatch, [packet])
    response = TestClient(app).post("/api/tts/speech", json={"input": "test"})
    assert response.status_code == 503
    assert stream.closed


def test_gpt_stream_starts_before_the_last_packet_and_releases_on_stop(tmp_path, monkeypatch):
    import asyncio

    def blocks():
        yield _voice_wav(b"\x00\x10" * 16, size=0)
        pytest.fail("The rest of this utterance should not be prefetched")

    stream = _mock_gpt_stream(tmp_path, monkeypatch, blocks())

    async def play():
        rate, audio = await tts.synthesize("First", "en")
        assert rate == 32000
        assert await anext(audio) == b"\x00\x10" * 16
        await audio.aclose()

    asyncio.run(play())
    assert stream.closed


def test_gpt_short_stream_reports_truncation_and_closes_upstream(tmp_path, monkeypatch):
    import asyncio

    stream = _mock_gpt_stream(tmp_path, monkeypatch, [_voice_wav(b"1234", size=8)])

    async def play():
        _, audio = await tts.synthesize("Short", "en")
        with pytest.raises(tts.TtsError, match="Truncated"):
            async for _ in audio:
                pass

    asyncio.run(play())
    assert stream.closed
