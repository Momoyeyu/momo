"""End-to-end voice protocol checks use local synthetic bytes and reserved test URLs."""
from __future__ import annotations

import asyncio
import base64
import json
import uuid

import httpx
import pytest
from fastapi.testclient import TestClient

from app.adapters.desktop import Exchange
from app.api.application import routes
from app.main import app
from app.services import tts, tts_protocol, tts_sessions


PCM = b"\x00\x01" * 127
HEADERS = {"Content-Type": "audio/pcm", "X-Momo-Protocol": "momo-tts/v1", "X-Sample-Rate": "24000"}
BASE = "https://voice.test/prefix"


class Provider:
    def __init__(self):
        self.calls = []
        self.references = []
        self.speech = []
        self.deleted = []
        self.capabilities = {"protocol": "momo-tts/v1", "engine": "gpt", "ready": True, "resident": False}
        self.answer = lambda body: httpx.Response(200, headers=HEADERS, content=PCM)
        self.error = None

    async def respond(self, request):
        path = request.url.path.removeprefix("/prefix")
        self.calls.append((request.method, path, request.headers.get("authorization")))
        if path == "/v1/capabilities":
            if self.error:
                return self.error(request)
            return httpx.Response(200, json=self.capabilities)
        if path == "/v1/references":
            self.references.append(json.loads(request.content))
            await asyncio.sleep(.002)  # overlap the next sentence
            return httpx.Response(201, json={"reference_id": f"ref-{len(self.references)}"})
        if path == "/v1/speech":
            body = json.loads(request.content)
            self.speech.append(body)
            response = self.answer(body)
            return await response if asyncio.iscoroutine(response) else response
        if path.startswith("/v1/requests/"):
            assert request.method == "DELETE"
            self.deleted.append(path.split("/")[-1])
            return httpx.Response(204)
        if path.startswith("/v1/sessions/"):
            assert not request.content
            return httpx.Response(204)
        if path == "/v1/warmup":
            return httpx.Response(200, json={"ready": True, "resident": True})
        pytest.fail(f"Unexpected TTS operation: {request.method} {path}")


@pytest.fixture
def voice(tmp_path, monkeypatch):
    cfg = {"url": BASE + "/", "voice": "sample.wav", "key": "gpt-key", "prompt": "测试。",
           "indexUrl": BASE, "indexKey": "index-key"}
    (tmp_path / cfg["voice"]).write_bytes(b"synthetic")
    monkeypatch.setattr(tts, "REF_DIR", tmp_path)
    monkeypatch.setattr(tts, "_cfg", lambda: cfg)
    provider = Provider()
    create = httpx.AsyncClient
    monkeypatch.setattr(tts.httpx, "AsyncClient", lambda **options: create(
        **{"transport": httpx.MockTransport(provider.respond), **options},
    ))
    return provider


async def play(lang="en"):
    rate, stream = await tts.synthesize("Voice", lang)
    assert rate == 24000
    return b"".join([item async for item in stream])


@pytest.mark.parametrize("engine,key", [("index", "index-key"), ("gpt", "gpt-key")])
def test_request_separates_each_cue_and_never_changes_the_script(voice, engine, key):
    tts._cfg()["engine"] = "index-tts" if engine == "index" else "gpt-sovits"
    voice.capabilities["engine"] = engine
    intent = {"scene": "night", "mood": "quiet"}
    request = {"input": "Hello, Friend!", "lang": "ja", "intent": intent, "pronunciations": {"Friend": "フレンド"}}
    reply = TestClient(app).post("/api/tts/speech", json=request)
    assert reply.status_code == 200 and reply.content == PCM
    assert reply.headers["x-sample-rate"] == "24000"
    assert [x[1] for x in voice.calls] == ["/v1/capabilities", "/v1/references", "/v1/speech"]
    assert all(auth == "Bearer " + key for _, _, auth in voice.calls)
    assert voice.references == [{
        "filename": "sample.wav", "language": "auto",
        **({"transcript": "测试。"} if engine == "gpt" else {}),
        "audio_base64": base64.b64encode(b"synthetic").decode(),
    }]
    assert len(voice.speech) == 1
    payload = voice.speech[0]
    assert uuid.UUID(payload.pop("request_id")).version == 4
    assert payload == {
        "reference_id": "ref-1", "language": "ja", "text": request["input"],
        "intent": intent, "pronunciations": request["pronunciations"], "timeout_ms": 120000,
    }
    assert not voice.deleted


@pytest.mark.parametrize("invalid", [
    {"intent": {"mood": "read this"}}, {"intent": {"scene": "external", "model": "unused"}},
    {"pronunciations": {"Friend": "https://example.test"}},
    {"pronunciations": {"x" * 65: "spoken"}}, {"pronunciations": {"Name": "a" * 65}},
])
def test_bad_intent_or_pronunciation_cannot_reach_the_provider(voice, invalid):
    reply = TestClient(app).post("/api/tts/speech", json={"input": "test", **invalid})
    assert reply.status_code == 422
    assert not voice.calls


def test_concurrent_voice_registration_and_configuration_invalidation(voice, tmp_path):
    async def run():
        replies = await asyncio.gather(*(play(lang) for lang in ("zh","ja","en","ja","zh")))
        assert replies == [PCM] * 5
        assert len(voice.references) == 1
        assert {p["reference_id"] for p in voice.speech} == {"ref-1"}
        assert len({p["request_id"] for p in voice.speech}) == 5
        assert [c[0] for c in voice.calls].count("GET") == 1
        assert "gpt-key" not in repr(tts.provider(tts._cfg()))
        cfg = tts._cfg()
        cfg["prompt"] = "New transcription"
        await play()
        (tmp_path / cfg["voice"]).write_bytes(b"second reference")
        await play()
        cfg["key"] = "replacement-key"
        await play()
        cfg["url"] = "https://other.test/prefix"
        await play()
        cfg.update(engine="index-tts",indexUrl=cfg["url"],indexKey=cfg["key"])
        voice.capabilities["engine"] = "index"
        await play()
        assert len(voice.references) == 6
        assert voice.references[1]["transcript"] == "New transcription"
        assert base64.b64decode(voice.references[2]["audio_base64"]) == b"second reference"
    asyncio.run(run())


def test_only_reference_missing_allows_one_retry_even_for_parallel_requests(voice):
    async def run():
        await play()
        def respond(body):
            if body["reference_id"] == "ref-1":
                return httpx.Response(404, json={"error":{"code":"reference_missing"}})
            return httpx.Response(200, content=PCM, headers=HEADERS)
        voice.answer = respond
        assert await asyncio.gather(play(), play(), play()) == [PCM] * 3
        assert len(voice.references) == 2
        voice.answer = lambda _: httpx.Response(404, json={"error":{"code":"reference_missing"}})
        before = len(voice.speech)
        with pytest.raises(tts.TtsError):
            await play()
        assert len(voice.references) == 3 and len(voice.speech) == before + 2
        assert not voice.deleted
    asyncio.run(run())


@pytest.mark.parametrize("code", [401,403,429,500,503])
def test_capability_errors_do_not_fall_back_or_start_generation(voice, code):
    voice.error = lambda _: httpx.Response(code)
    with pytest.raises(tts.TtsError):
        asyncio.run(play())
    assert [call[1] for call in voice.calls] == ["/v1/capabilities"]


@pytest.mark.parametrize("code", [401,403,404,409,429,500,503])
def test_synthesis_failure_does_not_retry_or_switch_protocol(voice, code):
    voice.answer = lambda _: httpx.Response(code, json={"error":{"code":"not_available","retryable":True}})
    with pytest.raises(tts.TtsError):
        asyncio.run(play())
    assert len(voice.speech) == len(voice.references) == 1
    assert not voice.deleted


def test_rejects_engine_mismatch_and_checks_ready_without_loading_voice(voice):
    voice.capabilities["ready"] = False
    assert asyncio.run(tts.status())["reachable"] is False
    voice.capabilities["engine"] = "index"
    with pytest.raises(tts.TtsError, match="engine"):
        asyncio.run(play())
    assert not voice.references and not voice.speech


@pytest.mark.parametrize("headers", [
    {"X-Sample-Rate":"0"}, {"X-Sample-Rate":"invalid"}, {"Content-Type":"text/html"},
    {"X-Momo-Protocol":"unknown"},
])
def test_malformed_audio_never_reaches_the_player(voice, headers):
    voice.answer = lambda _: httpx.Response(200, content=b"not speech", headers={**HEADERS,**headers})
    reply = TestClient(app).post("/api/tts/speech", json={"input":"test"})
    assert reply.status_code == 503
    assert len(voice.speech) == 1 and voice.deleted == [voice.speech[0]["request_id"]]


@pytest.mark.parametrize("first_packet", [False, True])
def test_desktop_cancel_before_or_after_first_pcm_releases_upstream_once(voice, first_packet):
    class Pipe:
        def send(self, *_):
            pass

    async def run():
        waiting = asyncio.Event()
        class Body(httpx.AsyncByteStream):
            async def __aiter__(self):
                if first_packet:
                    yield PCM
                waiting.set()
                await asyncio.Future()
        voice.answer = lambda _: httpx.Response(200, headers=HEADERS, stream=Body())
        exchange = Exchange(Pipe(), {"type":"request", "id":42, "method":"POST", "path":"/api/tts/speech",
                                     "content-type":"application/json"}, b'{"input":"test","lang":"en"}')
        producer = asyncio.create_task(exchange.run(routes()))
        # Keep the one-second cancellation deadline independent of startup.
        await asyncio.wait_for(waiting.wait(), 5)
        exchange.receive_frame({"type":"cancel"}, b"")
        await asyncio.wait_for(producer, 1)
        assert len(voice.speech) == 1
        assert voice.deleted == [voice.speech[0]["request_id"]]
    asyncio.run(run())


def test_timeout_cancels_generation_while_waiting_for_headers(voice, monkeypatch):
    async def stall(_):
        await asyncio.Future()
    voice.answer = stall
    monkeypatch.setattr(tts, "SPEECH_SECONDS", .08)
    with pytest.raises(tts.TtsError, match="speech.timeout"):
        asyncio.run(play())
    assert len(voice.speech) == 1
    assert voice.deleted == [voice.speech[0]["request_id"]]


def test_stream_close_does_not_wait_for_another_voice_packet(voice):
    class Body(httpx.AsyncByteStream):
        closed = False

        async def __aiter__(self):
            yield PCM
            await asyncio.Future()

        async def aclose(self):
            self.closed = True

    async def run():
        body = Body()
        voice.answer = lambda _: httpx.Response(200, headers=HEADERS, stream=body)
        _, stream = await tts.synthesize("test", "en")
        assert await anext(stream) == PCM
        await stream.aclose()
        assert body.closed
        assert voice.deleted == [voice.speech[0]["request_id"]]
    asyncio.run(run())


@pytest.mark.parametrize("resident,prime", [(False,False),(True,False),(False,True)])
def test_lease_warms_only_an_idle_cold_worker_then_releases(voice, monkeypatch, resident, prime):
    async def run():
        voice.capabilities["resident"] = resident
        monkeypatch.setattr(tts_sessions, "_WARMUP_GRACE", .04)
        monkeypatch.setattr(tts_sessions, "_RENEW_SECONDS", .025)
        monkeypatch.setattr(tts_sessions, "_CHECK_SECONDS", .01)
        target = tts_sessions.Target("desktop","gpt-sovits",BASE,"Bearer gpt-key")
        manager = tts_sessions.VoiceSessions(lambda: target)
        ready, renewed, settled = asyncio.Event(), asyncio.Event(), asyncio.Event()
        warm = tts_sessions._Lease._warm_if_idle

        async def finished(lease, client, selected):
            await warm(lease, client, selected)
            settled.set()

        async def handle(request):
            result = await voice.respond(request)
            if request.method == "PUT":
                if ready.is_set():
                    renewed.set()
                ready.set()
            return result

        monkeypatch.setattr(tts_sessions._Lease, "_warm_if_idle", finished)
        async with manager.running(transport=httpx.MockTransport(handle)):
            async with asyncio.timeout(5):
                await ready.wait()
                if prime:
                    assert await play("zh") == PCM
                await renewed.wait()
                if not resident:
                    await settled.wait()
        calls = [(method,path) for method,path,_ in voice.calls]
        paths = [p for m,p in calls if m == "PUT"]
        assert len(paths) >= 2 and len(set(paths)) == 1
        assert uuid.UUID(paths[0].removeprefix("/v1/sessions/")).version == 4
        assert calls[-1] == ("DELETE", paths[0])
        assert calls.count(("POST", "/v1/warmup")) == int(not resident and not prime)
        assert calls.count(("POST", "/v1/speech")) == int(prime)
    asyncio.run(run())


def test_speech_waits_for_existing_worker_start_and_renewal_does_not_block(voice, monkeypatch):
    async def run():
        monkeypatch.setattr(tts_sessions, "_WARMUP_GRACE", .005)
        monkeypatch.setattr(tts_sessions, "_RENEW_SECONDS", .02)
        monkeypatch.setattr(tts_sessions, "_CHECK_SECONDS", .005)
        started = asyncio.Event()
        release = asyncio.Event()
        renewed = asyncio.Event()
        async def delayed(request):
            if request.url.path.endswith("/warmup"):
                started.set()
                await release.wait()
            if request.method == "PUT" and started.is_set():
                renewed.set()
            return await voice.respond(request)
        target = tts_sessions.Target("desktop","gpt-sovits",BASE,"Bearer gpt-key")
        manager = tts_sessions.VoiceSessions(lambda: target)
        async with manager.running(transport=httpx.MockTransport(delayed)):
            await asyncio.wait_for(started.wait(), 1)
            speech = asyncio.create_task(play())
            await asyncio.wait_for(renewed.wait(), 2)
            assert len([x for x in voice.calls if x[0] == "PUT"]) >= 2
            assert not voice.speech
            release.set()
            assert await speech == PCM
        assert len(voice.speech) == 1
        assert voice.calls[-1][0] == "DELETE"
    asyncio.run(run())


@pytest.mark.parametrize("code", ["unauthorized", "reference_duration", "busy", "not_known"])
def test_error_details_only_contain_localizable_public_codes(voice, code):
    voice.answer = lambda _: httpx.Response(422, json={"error": {"code":code, "message":"private input"}})
    result = TestClient(app).post("/api/tts/speech", json={"input":"test"})
    assert result.status_code == 503
    assert result.json() == {"detail":"speech." + (code if code != "not_known" else "synthesis_failed")}


def test_reference_registration_accepts_only_basename_and_does_not_copy_settings_secrets(voice):
    filename = r"shared\my-voice.ogg"
    result = tts.save_ref(filename, b"synthetic")
    assert result["name"] == "my-voice.ogg"
    tts._cfg().update(voice=filename)
    asyncio.run(play())
    assert voice.references[0]["filename"] == result["name"]
    assert "gpt-key" not in json.dumps(voice.references)


def test_v1_transcript_omitted_if_no_text_is_configured(voice):
    tts._cfg()["prompt"] = ""
    asyncio.run(play())
    assert "transcript" not in voice.references[0]
    assert voice.references[0]["language"] == "auto"


def test_legacy_gpt_preserves_text_without_passing_control_fields_or_spelling(voice, monkeypatch):
    import io
    import wave

    tts._cfg()["url"] = BASE + "/tts"
    wav = io.BytesIO()
    with wave.open(wav, "wb") as f:
        f.setparams((1,2,24000,0,"NONE","none"))
        f.writeframes(PCM)
    requests = []
    def serve(request):
        requests.append(request)
        if request.method == "GET":
            return httpx.Response(200,json={"protocol":"third-party"})
        return httpx.Response(200,content=wav.getvalue())
    create = httpx.AsyncClient
    monkeypatch.setattr(tts.httpx,"AsyncClient",lambda **kwargs:create(transport=httpx.MockTransport(serve), **kwargs))
    input_body = {"input": "A Friend", "lang": "zh", "intent":{"mood":"bright"}, "pronunciations":{"Friend":"朋友"}}
    response = TestClient(app).post("/api/tts/speech", json=input_body)
    assert response.status_code == 200 and response.content == PCM
    assert len(requests) == 2
    assert requests[1].url.path == "/prefix/tts"
    legacy = json.loads(requests[1].content)
    assert legacy["text"] == input_body["input"]
    assert not set(legacy).intersection({"pronunciations", "intent", "reference_id", "request_id"})


@pytest.mark.parametrize("change", ["leave", "switch", "resident"])
def test_pending_warmup_rechecks_ownership_and_residency(voice, monkeypatch, change):
    async def run():
        monkeypatch.setattr(tts_sessions, "_WARMUP_GRACE", .08)
        monkeypatch.setattr(tts_sessions, "_RENEW_SECONDS", .02)
        monkeypatch.setattr(tts_sessions, "_CHECK_SECONDS", .005)
        entered = asyncio.Event()
        selected = tts_sessions.Target("desktop", "gpt-sovits", BASE, "Bearer gpt-key")
        async def handle(request):
            result = await voice.respond(request)
            if request.method == "PUT":
                resident = change == "resident" and entered.is_set()
                entered.set()
                return httpx.Response(200, json={"resident":resident,"expiresIn":45})
            return result
        manager = tts_sessions.VoiceSessions(lambda: selected)
        async with manager.running(transport=httpx.MockTransport(handle)):
            await asyncio.wait_for(entered.wait(), 1)
            if change == "leave":
                selected = None
            elif change == "switch":
                voice.capabilities.update(engine="index",resident=True)
                selected = tts_sessions.Target("desktop","index-tts",BASE,"Bearer index-key")
                entered.clear()
                manager.wake()
                await asyncio.wait_for(entered.wait(), 1)
                selected = None
            manager.wake()
            await asyncio.sleep(.12)
        assert not [path for method,path,_ in voice.calls if path == "/v1/warmup"]
        assert voice.calls[-1][0] == "DELETE"
    asyncio.run(run())


def test_recover_once_after_a_restart_never_every_renewal(voice, monkeypatch):
    async def run():
        monkeypatch.setattr(tts_sessions, "_WARMUP_GRACE", .001)
        monkeypatch.setattr(tts_sessions, "_RENEW_SECONDS", .01)
        monkeypatch.setattr(tts_sessions, "_CHECK_SECONDS", .003)
        target = tts_sessions.Target("desktop","gpt-sovits",BASE,"Bearer gpt-key")
        sequence = iter([False,False,False,True,False,False,False,False])
        done = asyncio.Event()
        async def answer(request):
            result = await voice.respond(request)
            if request.method == "PUT":
                resident = next(sequence,None)
                if resident is None:
                    done.set()
                return httpx.Response(200,json={"resident":bool(resident)})
            if request.url.path.endswith("/warmup"):
                return httpx.Response(503)
            return result
        lifecycle = tts_sessions.VoiceSessions(lambda: target)
        async with lifecycle.running(transport=httpx.MockTransport(answer)):
            await asyncio.wait_for(done.wait(),1)
        assert [call[1] for call in voice.calls].count("/v1/warmup") == 2
        assert voice.calls[-1][0] == "DELETE"
    asyncio.run(run())


def test_unreachable_server_gets_one_probe_for_a_burst_of_prefetched_sentences(voice):
    def fail(request):
        raise httpx.ConnectTimeout("provider stalled", request=request)
    voice.error = fail

    async def exercise():
        failures = await asyncio.gather(*(play() for _ in range(6)), return_exceptions=True)
        assert all(isinstance(err, tts.TtsError) and str(err) == "speech.timeout" for err in failures)
        assert len(voice.calls) == 1
        assert not voice.references
        voice.error = None
        assert (await tts.status())["reachable"]  # an explicit status refresh can recover immediately
        assert await play() == PCM
    asyncio.run(exercise())


def test_rejected_refresh_never_reuses_a_cached_legacy_route(voice):
    async def exercise():
        voice.error = lambda _: httpx.Response(404)
        async with httpx.AsyncClient() as client:
            endpoint = tts.provider(tts._cfg())
            assert await tts_protocol.discover(client, endpoint) is None
            voice.error = lambda _: httpx.Response(401)
            with pytest.raises(tts.TtsError, match="unauthorized"):
                await tts_protocol.discover(client, endpoint, refresh=True)
            with pytest.raises(tts.TtsError, match="unauthorized"):
                await play()
            assert len(voice.calls) == 2
            assert all(call[0] == "GET" for call in voice.calls)
    asyncio.run(exercise())


@pytest.mark.parametrize("chunks", [[b""], [b"\x42"]])
def test_incomplete_first_frame_fails_before_an_audio_response(voice,chunks):
    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            for block in chunks:
                yield block
    voice.answer = lambda _: httpx.Response(200,headers=HEADERS,stream=Body())
    response = TestClient(app).post("/api/tts/speech", json={"input":"test"})
    assert response.status_code == 503
    assert response.json() == {"detail":"speech.synthesis_failed"}


def test_fragmented_pcm_is_assembled_without_deferring_the_first_complete_sample(voice):
    class Body(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield PCM[:1]
            yield PCM[1:5]
            yield PCM[5:17]
            yield PCM[17:]

    async def run():
        voice.answer = lambda _: httpx.Response(200,headers=HEADERS,stream=Body())
        _, source = await tts.synthesize("test","en")
        head = await anext(source)
        assert head == PCM[:4]
        rest = [block async for block in source]
        assert all(len(block)%2==0 for block in rest)
        assert head+b"".join(rest) == PCM
        assert not voice.deleted
    asyncio.run(run())


def test_passive_readiness_distinguishes_cold_and_resident_v1(voice):
    for resident in (False, True):
        voice.capabilities["resident"] = resident
        info = asyncio.run(tts.status())
        assert info["reachable"] and info["resident"] is resident
    assert not voice.references and not voice.speech
