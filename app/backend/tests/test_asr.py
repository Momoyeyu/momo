"""内置 ASR：状态与 WS 协议。

真模型（~240MB）不进 CI：用 stub session 验证协议形状；
模型存在时额外跑一条端到端（否则 skip）。
"""
from __future__ import annotations

import wave
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.services import asr


class _StubSession:
    """协议用的替身：固定吐事件，验证 API 层的转发与收尾。"""

    def warmup(self):
        pass

    def __init__(self, lang, *, microphone) -> None:
        assert microphone
        self.lang = lang

    def feed(self, pcm: bytes):
        # 第一帧触发开始说话 + 一段文本；之后静默
        if not getattr(self, "_sent", False):
            self._sent = True
            return [
                {"type": "speech_started"},
                {"type": "transcript", "text": "测试文本"},
            ]
        return []

    def flush(self):
        return [{"type": "transcript", "text": "收尾文本"}]

    def close(self):
        self.closed = True


def test_a_retracted_vad_onset_can_release_pending_desktop_typing(stub_models, monkeypatch):
    class Detector:
        count = 0

        def accept_waveform(self, chunk):
            self.count += 1

        def is_speech_detected(self):
            return self.count == 1

        def empty(self):
            return True

    monkeypatch.setattr(asr, "_vad", lambda **kwargs: Detector())
    session = asr.AsrSession("zh", microphone=True)
    try:
        assert session.feed(b"\x00\x40" * 512) == [{"type":"speech_started"}]
        assert session.feed(bytes(1024)) == [{"type":"speech_discarded"}]
        assert session.feed(bytes(1024)) == []
    finally:
        session.close()


def test_status_shape():
    c = TestClient(app)
    body = c.get("/api/asr/status").json()
    assert body["engine"] == "sensevoice"
    assert isinstance(body["ready"], bool)
    assert isinstance(body["missing"], list)
    assert body["language"] in {"zh", "en", "ja", "auto"}


def test_stream_protocol(monkeypatch):
    monkeypatch.setattr(asr, "AsrSession", _StubSession)
    c = TestClient(app)
    with c.websocket_connect("/api/asr/stream") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(b"\x00\x01" * 1600)
        ev1 = ws.receive_json()
        ev2 = ws.receive_json()
        assert [ev1["type"], ev2["type"]] == ["speech_started", "transcript"]
        assert ev2["text"] == "测试文本"
        ws.send_text('{"type":"finalize"}')
        assert ws.receive_json()["text"] == "收尾文本"
        assert ws.receive_json()["type"] == "finalized"


def test_stream_reports_missing_models(monkeypatch):
    def boom(lang: str, *, microphone):
        raise asr.AsrError("模型缺失：sense-voice/model.int8.onnx")

    monkeypatch.setattr(asr, "AsrSession", boom)
    c = TestClient(app)
    with c.websocket_connect("/api/asr/stream") as ws:
        ev = ws.receive_json()
        assert ev["type"] == "error" and "模型缺失" in ev["message"]


@pytest.mark.skipif(not asr.ready(), reason="内置 ASR 模型未下载")
def test_end_to_end_wav(tmp_path: Path):
    """真模型：合成一段静音+语音，校验拿到最终文本。

    用纯静音会得到空文本（VAD 不触发），所以这里只断言协议闭环：
    ready →（可能有 speech_started）→ finalized。
    """
    wav = tmp_path / "silence.wav"
    with wave.open(str(wav), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"\x00\x00" * 16000)

    c = TestClient(app)
    with c.websocket_connect("/api/asr/stream") as ws:
        assert ws.receive_json()["type"] == "ready"
        ws.send_bytes(wav.read_bytes()[44:])
        ws.send_text('{"type":"finalize"}')
        while True:
            ev = ws.receive_json()
            if ev["type"] == "finalized":
                break
            assert ev["type"] in {"speech_started", "transcript"}


@pytest.fixture
def stub_models(monkeypatch):
    """Exercise native resource ownership without loading the 228 MiB model."""
    import sys
    import types
    calls = []

    class Recognizer:
        @staticmethod
        def from_sense_voice(**kwargs):
            calls.append(kwargs["language"])
            return object()

    monkeypatch.setitem(sys.modules, "sherpa_onnx", types.SimpleNamespace(OfflineRecognizer=Recognizer))
    monkeypatch.setattr(asr, "_ensure_onnxruntime_lib", lambda: None)
    monkeypatch.setattr(asr, "_verify_models", lambda: None)
    monkeypatch.setattr(asr, "ready", lambda: True)
    monkeypatch.setattr(asr, "_vad", lambda: object())
    monkeypatch.setattr(asr, "_recognizers", {})
    monkeypatch.setattr(asr, "_active_sessions", 0)
    return calls


def test_recognizer_has_one_resident_language_and_releases_final_session(stub_models):
    first = asr.AsrSession("zh")
    second = asr.AsrSession("en")
    assert stub_models == ["zh", "en"]
    assert set(asr._recognizers) == {"en"}
    first.close()
    assert asr._active_sessions == 1
    assert len(asr._recognizers) == 1
    second.close()
    second.close()
    assert asr._active_sessions == 0
    assert not asr._recognizers
    assert second._vad is None
    with pytest.raises(asr.AsrError, match="关闭"):
        second.feed(b"\0\0")


def test_concurrent_sessions_allocate_one_recognizer(stub_models):
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=4) as pool:
        sessions = list(pool.map(asr.AsrSession, ["zh"] * 8))
    assert stub_models == ["zh"]
    assert asr._active_sessions == 8
    for session in sessions:
        session.close()
    assert not asr._recognizers


def test_integrity_rejects_corruption_and_caches_unchanged_files(tmp_path, monkeypatch):
    import hashlib
    import json
    model = tmp_path / "asr/sense-voice/model.int8.onnx"
    model.parent.mkdir(parents=True)
    model.write_bytes(b"valid model")
    manifest = {"files": [{"path": "sense-voice/model.int8.onnx", "size_bytes": 11,
                            "sha256": hashlib.sha256(b"valid model").hexdigest()}]}
    for relative in ("sense-voice/tokens.txt", "silero_vad.onnx"):
        resource = tmp_path / "asr" / relative
        resource.write_bytes(b"small")
        manifest["files"].append({"path": relative, "size_bytes": 5,
                                  "sha256": hashlib.sha256(b"small").hexdigest()})
    (model.parents[1] / "manifest.json").write_text(json.dumps(manifest))
    monkeypatch.setenv("MOMO_RESOURCES_DIR", str(tmp_path))
    monkeypatch.setattr(asr, "MODELS_DIR", tmp_path / "asr")
    monkeypatch.setattr(asr, "_integrity_stamp", None)
    asr._verify_models()
    stamp = asr._integrity_stamp
    asr._verify_models()
    assert asr._integrity_stamp is stamp
    model.write_bytes(b"bad content")
    with pytest.raises(asr.AsrError, match="损坏"):
        asr._verify_models()


def test_status_rejects_truncated_model_without_loading_or_hashing(tmp_path, monkeypatch):
    target = tmp_path / "model.int8.onnx"
    target.write_bytes(b"truncated")
    monkeypatch.setattr(asr, "MODEL_PATH", target)
    monkeypatch.setattr(asr, "_ensure_onnxruntime_lib", lambda: pytest.fail("status must not load native runtimes"))
    assert not asr.ready()
    assert "sense-voice/model.int8.onnx" in asr.missing_models()


def test_lazy_array_runtime_keeps_partial_pcm_and_decodes_completed_segments(stub_models, monkeypatch):
    from types import SimpleNamespace

    frames = []
    segments = []

    class Vad:
        def accept_waveform(self, samples):
            frames.append(samples.copy())
            segments.append(SimpleNamespace(samples=samples))

        def is_speech_detected(self):
            return bool(segments)

        def empty(self):
            return not segments

        @property
        def front(self):
            return segments[0]

        def pop(self):
            segments.pop(0)

    monkeypatch.setattr(asr, "_vad", Vad)
    session = asr.AsrSession("zh")
    monkeypatch.setattr(session, "_decode", lambda samples: asr.Recognition(str(len(samples))))
    try:
        assert session.feed(b"\x00\x40" * 256) == []
        started, segment = session.feed(b"\x00\xc0" * 256)
        assert started == {"type": "speech_started"}
        assert isinstance(segment, asr.SpeechSegment)
        assert segment.recognize().text == "512"
        assert list(frames[0]) == [0.5] * 256 + [-0.5] * 256
    finally:
        session.close()


def test_prerecorded_voice_keeps_the_first_word_and_never_duplicates_overlapping_padding(stub_models, monkeypatch):
    from types import SimpleNamespace

    import numpy as np

    queue = []
    class Vad:
        def accept_waveform(self, samples):
            assert len(samples) == 512

        def flush(self):
            queue.extend([SimpleNamespace(start=3200, samples=[0]*3400),
                          SimpleNamespace(start=9400, samples=[0]*1800)])

        @property
        def front(self):
            return queue[0]

        def empty(self):
            return not queue

        def pop(self):
            queue.pop(0)

    seen = []
    monkeypatch.setattr(asr, "_vad", Vad)
    session = asr.AsrSession("zh")
    try:
        def record(samples):
            seen.extend(np.rint(samples*32768).astype('int16').tolist())
            return 'speech'
        monkeypatch.setattr(session, '_transcribe', record)
        original = np.arange(12027, dtype='int16')
        assert session.transcribe_recording(original.tobytes()) == "speech speech"
        assert seen == original.tolist()
    finally:
        session.close()


def test_prerecorded_silence_and_empty_data_do_not_generate_speech(stub_models, monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(asr, "_vad", lambda: SimpleNamespace(accept_waveform=lambda x:None,
                                                            flush=lambda:None, empty=lambda:True))
    session = asr.AsrSession("zh")
    monkeypatch.setattr(session, "_transcribe", lambda *_: pytest.fail("silence was decoded"))
    try:
        assert session.transcribe_recording(bytes(32000)) == ""
        for data in (b"",b"x",bytes(32000 * 120 + 2)):
            with pytest.raises(ValueError):
                session.transcribe_recording(data)
    finally:
        session.close()
    with pytest.raises(asr.AsrError):
        session.transcribe_recording(b"\0\0")


def test_pending_native_decode_does_not_hold_a_closed_mic_or_delay_reconnect(stub_models, monkeypatch):
    import threading
    from concurrent.futures import ThreadPoolExecutor
    from types import SimpleNamespace

    import numpy as np

    monkeypatch.setattr(asr, "_vad", lambda **opts: object())
    started = threading.Event()
    gate = threading.Event()

    def decode(stream):
        started.set()
        assert gate.wait(5)
        stream.result = SimpleNamespace(text="stale")

    first = asr.AsrSession("zh", microphone=True)
    first.warmup()
    asr._recognizers["zh"] = SimpleNamespace(
        create_stream=lambda: SimpleNamespace(accept_waveform=lambda rate, audio: None),
        decode_stream=decode,
    )
    with ThreadPoolExecutor(max_workers=3) as pool:
        old = pool.submit(first._transcribe, np.ones(16000, dtype=np.float32))
        try:
            assert started.wait(2)
            pool.submit(first.close).result(timeout=0.4)
            other = pool.submit(asr.AsrSession, "auto", microphone=True).result(timeout=0.4)
            assert not old.done()
            other.close()
            assert asr._active_sessions == 0
            assert stub_models == ["zh"]
        finally:
            gate.set()
        assert old.result(timeout=2) == ""
        assert not asr._recognizers


def test_microphone_ready_and_barge_in_do_not_wait_for_model(monkeypatch):
    import threading

    from app.services import dictation

    entered, release, done = (threading.Event() for _ in range(3))

    class Loading:
        def __init__(self, lang, *, microphone):
            assert microphone

        def warmup(self):
            entered.set()
            release.wait(4)
            done.set()

        def feed(self, chunk):
            return [{"type": "speech_started"}]

        def close(self):
            pass

    monkeypatch.setattr(dictation, "enabled", lambda: False)
    monkeypatch.setattr(asr, "AsrSession", Loading)
    try:
        with TestClient(app).websocket_connect("/api/asr/stream") as ws:
            assert ws.receive_json()["type"] == "ready"
            assert entered.wait(1) and not done.is_set()
            ws.send_bytes(bytes(1024))
            assert ws.receive_json() == {"type": "speech_started"}
            assert not done.is_set()
            release.set()
    finally:
        release.set()


def test_cancelled_while_opening_eventually_disposes_local_model(monkeypatch):
    import asyncio
    import threading

    from app.api.asr import asr_stream
    from app.services import dictation

    opening, release, closed = (threading.Event() for _ in range(3))

    class Session:
        def __init__(self, language, *, microphone):
            opening.set()
            release.wait(4)

        def close(self):
            closed.set()

    class Socket:
        async def accept(self):
            pass

    monkeypatch.setattr(dictation, "enabled", lambda: True)
    monkeypatch.setattr(asr, "AsrSession", Session)

    async def exercise():
        task = asyncio.create_task(asr_stream(Socket()))
        try:
            assert await asyncio.to_thread(opening.wait, 2)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 1)
        finally:
            release.set()
        assert await asyncio.to_thread(closed.wait,1)

    asyncio.run(exercise())


def test_transport_cancellation_during_shutdown_still_releases_the_microphone(monkeypatch):
    import asyncio
    import threading

    from app.api.asr import asr_stream
    from app.services import dictation
    from app.services.microphone_stream import TranscriptDelivery

    closed = threading.Event()

    class Session(_StubSession):
        def close(self):
            closed.set()

    class Socket:
        async def accept(self):
            pass

        async def send_json(self, event):
            assert event["type"] == "ready"

        async def receive(self):
            return {"type": "websocket.disconnect"}

        async def close(self):
            pass

    async def exercise():
        stopping = asyncio.Event()
        original = TranscriptDelivery.close

        async def close(delivery):
            await original(delivery)
            stopping.set()
            await asyncio.sleep(0)

        monkeypatch.setattr(TranscriptDelivery, "close", close)
        monkeypatch.setattr(dictation, "enabled", lambda: False)
        monkeypatch.setattr(asr, "AsrSession", Session)
        handler = asyncio.create_task(asr_stream(Socket()))
        async with asyncio.timeout(3):
            await stopping.wait()
            handler.cancel()
            with pytest.raises(asyncio.CancelledError):
                await handler
        assert await asyncio.to_thread(closed.wait, 1)

    asyncio.run(exercise())


@pytest.mark.parametrize("op", ["feed", "flush"])
def test_close_deallocates_the_detector_after_its_last_native_call(stub_models, monkeypatch, op):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    entered, resume, closing = (threading.Event() for _ in range(3))

    class InUse:
        def accept_waveform(self, chunk):
            entered.set()
            assert resume.wait(3)

        def is_speech_detected(self):
            return False

        def empty(self):
            return True

        def flush(self):
            entered.set()
            assert resume.wait(3)

    monkeypatch.setattr(asr, "_vad", lambda **kwargs: InUse())
    session = asr.AsrSession("zh", microphone=True)

    if op == "flush":
        # Force a partial frame through the native detector during flush.
        assert session.feed(bytes(500)) == []

    def stop():
        closing.set()
        session.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        work = pool.submit(session.feed, bytes(1024)) if op == "feed" else pool.submit(session.flush)
        try:
            assert entered.wait(1)
            shutdown = pool.submit(stop)
            assert closing.wait(1)
        finally:
            resume.set()
        assert work.result(timeout=2) == []
        shutdown.result(timeout=2)
    assert session._vad is None and session._early is None
    assert asr._active_sessions == 0


@pytest.mark.skipif(not asr.ready(), reason="Needs the bundled Silero detector")
def test_rounding_residue_does_not_interrupt_or_trigger_decoding():
    """Two isolated s16 samples after digital echo cancellation triggered Silero."""
    import numpy as np

    raw = np.zeros(155 * 512, dtype="<i2")
    raw[108 * 512 + 42] = 1
    raw[117 * 512 + 265] = -1
    session = asr.AsrSession("zh", microphone=True)
    try:
        assert session.feed(raw.tobytes()) + session.flush() == []
    finally:
        session.close()


def test_mic_confirms_audio_before_onset_preview_and_final(stub_models, monkeypatch):
    from types import SimpleNamespace
    import numpy as np

    class Detector:
        def __init__(self):
            self.front = None

        def accept_waveform(self, frame):
            self.front = SimpleNamespace(samples=frame.tolist())

        def is_speech_detected(self):
            return True

        def empty(self):
            return self.front is None

        def pop(self):
            self.front = None

        def flush(self):
            pass

    monkeypatch.setattr(asr, "_vad", lambda **_: Detector())
    session = asr.AsrSession("en", microphone=True)
    bits = np.zeros(512, dtype="<i2")
    bits[42] = 1
    quiet = np.tile(np.array([-3, -2, 2, 3], dtype="<i2"), 128)
    try:
        assert session.feed(bits.tobytes() * 7) == []
        # The detector is still high. The first actual signal must be enough.
        onset, preview, final = session.feed(quiet.tobytes())
        assert onset == {"type": "speech_started"}
        assert preview.preview and not final.preview
        np.testing.assert_array_equal(final.audio, quiet / 32768.0)
        assert not session.flush()
        assert not session.feed(bits.tobytes() * 7)
        assert not session.flush()
    finally:
        session.close()


@pytest.mark.parametrize("mode", ["desktop", "started", "none", "phone", "renewed", "retired", "no-owner", "foreign"])
def test_startup_vad_progress_is_bounded_ordered_and_optional(mode, monkeypatch):
    from app.api import asr as endpoint

    class Stream(_StubSession):
        def feed(self, pcm):
            self.frames = getattr(self, "frames", 0) + 1
            if mode == "started" and self.frames == 2:
                return [{"type":"speech_started"}]
            return []

        def flush(self):
            return [{"type":"speech_discarded"}] if mode == "started" else []

    owner = ("local","lease",2)
    visit = endpoint._SpeechVisit("other" if mode == "foreign" else "lease", 2, 8)
    monkeypatch.setattr(endpoint, "_meeting_owner", lambda:None if mode=="no-owner" else owner)
    monkeypatch.setattr(endpoint, "_desktop_visit", lambda:None if mode=="none" else visit)
    monkeypatch.setattr(endpoint, "_phone_busy", lambda:mode=="phone")
    monkeypatch.setattr(asr, "AsrSession", Stream)
    with TestClient(app).websocket_connect("/api/asr/stream") as ws:
        assert ws.receive_json()["type"] == "ready"
        if mode=="renewed":
            visit = endpoint._SpeechVisit("lease",2,9)
        if mode=="retired":
            visit = None
        for _ in range(40):
            ws.send_bytes(bytes(8192))
        ws.send_json({"type":"finalize"})
        events = []
        while True:
            msg = ws.receive_json()
            if msg["type"] == "finalized":
                break
            events.append(msg)
        progress = [msg for msg in events if msg["type"]=="speech_progress"]
        if mode=="started":
            assert [e["type"] for e in events] == ["speech_progress", "speech_started", "speech_discarded"]
            assert progress == [{"type":"speech_progress","samples":4096}]
        elif mode=="desktop":
            assert 1 <= len(progress) <= 34
            assert progress[0] == {"type":"speech_progress","samples":4096}
            assert [msg["samples"] for msg in progress] == sorted({msg["samples"] for msg in progress})
            assert 128000 <= progress[-1]["samples"] < 144000
            assert all(set(msg)=={"type","samples"} for msg in progress)
        else:
            assert not progress
