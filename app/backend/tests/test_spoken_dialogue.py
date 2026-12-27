"""Speech projection crosses the real HTTP / desktop adapters, without audio I/O."""

from __future__ import annotations

import asyncio
import base64
import io
import json
import wave

import httpx
import pytest
from fastapi.testclient import TestClient

from app.adapters.desktop import Exchange
from app.api.application import routes
from app.core.sentences import SentenceStream
from app.main import app
from app.services import tts

ORIGINAL = "你好呀，小夏——这回算是见着名字对上人了。"
SPOKEN = "你好呀，小夏，这回算是见着名字对上人了。"
REFERENCE = "小夏——录音原话，08:05，百分之十。"
PCM = b"\x02\x00" * 240


@pytest.fixture
def provider(tmp_path, monkeypatch):
    reference = tmp_path / "synthetic.wav"
    reference.write_bytes(b"synthetic reference")
    cfg = {
        "url": "https://speech.test",
        "indexUrl": "https://speech.test",
        "voice": reference.name,
        "prompt": REFERENCE,
    }
    monkeypatch.setattr(tts, "_cfg", lambda: cfg)
    monkeypatch.setattr(tts, "ref_path", lambda _: reference)
    calls = []
    client = httpx.AsyncClient

    def connect(engine, version):
        cfg["engine"] = engine

        def respond(request):
            path = request.url.path
            body = json.loads(request.content) if request.content else {}
            calls.append((path, body))
            if path == "/v1/capabilities":
                if version == "legacy":
                    return httpx.Response(404)
                return httpx.Response(
                    200,
                    json={
                        "protocol": "momo-tts/v1",
                        "engine": "index" if engine == "index-tts" else "gpt",
                        "ready": True,
                        "resident": True,
                    },
                )
            if path == "/v1/references":
                return httpx.Response(201, json={"reference_id": "fixture"})
            if path == "/v1/speech":
                return httpx.Response(
                    200,
                    content=PCM,
                    headers={
                        "content-type": "audio/pcm",
                        "x-momo-protocol": "momo-tts/v1",
                        "x-sample-rate": "24000",
                    },
                )
            assert path in {"/tts", "/v1/audio/speech"}
            raw = io.BytesIO()
            with wave.open(raw, "wb") as output:
                output.setparams((1, 2, 24000, 0, "NONE", "none"))
                output.writeframes(PCM)
            return httpx.Response(200, content=raw.getvalue())

        monkeypatch.setattr(
            tts.httpx,
            "AsyncClient",
            lambda **options: client(transport=httpx.MockTransport(respond), **options),
        )
        return calls

    return connect


def desktop(payload):
    frames = []

    class Pipe:
        def send(self, header, data=b""):
            frames.append((header, data))

    async def run():
        exchange = Exchange(
            Pipe(),
            {
                "type": "request",
                "id": 8,
                "method": "POST",
                "path": "/api/tts/speech",
                "content-type": "application/json",
            },
            json.dumps(payload, ensure_ascii=False).encode(),
        )
        await exchange.run(routes())

    asyncio.run(run())
    assert frames[-1][0]["end"] and all(h["type"] == "response" for h, _ in frames)
    return frames[0][0], b"".join(b for _, b in frames)


@pytest.mark.parametrize("version", ["v1", "legacy"])
@pytest.mark.parametrize("engine", ["gpt-sovits", "index-tts"])
def test_only_spoken_text_changes_on_both_transports(provider, engine, version):
    calls = provider(engine, version)
    stream = SentenceStream()
    sentences = [sentence for ch in ORIGINAL for sentence in stream.push(ch)] + stream.flush()
    assert [s.text for s in sentences] == [ORIGINAL]
    for scene in ("chat", "replay"):
        body = {
            "input": sentences[0].text,
            "lang": "zh",
            "intent": {"scene": scene, "mood": "bright"},
            "pronunciations": {"小夏": "小霞"},
        }
        if scene == "chat":
            head, pcm = desktop(body)
            assert head["status"] == 200 and head["headers"]["x-sample-rate"] == "24000"
            assert pcm == PCM
        else:
            reply = TestClient(app).post("/api/tts/speech", json=body)
            assert reply.status_code == 200 and reply.content == PCM
        path, sent = calls[-1]
        if version == "v1":
            assert path == "/v1/speech"
            assert sent["text"] == SPOKEN
            assert sent["pronunciations"] == body["pronunciations"] and sent["intent"] == body["intent"]
            registration = next(req for url, req in calls if url == "/v1/references")
            assert registration.get("transcript") == (REFERENCE if engine == "gpt-sovits" else None)
            assert base64.b64decode(registration["audio_base64"]) == b"synthetic reference"
        else:
            assert not set(sent) & {"pronunciations", "intent", "request_id"}
            if engine == "gpt-sovits":
                assert path == "/tts" and sent["text"] == SPOKEN
                assert sent["prompt_text"] == REFERENCE
            else:
                assert path == "/v1/audio/speech" and sent["input"] == SPOKEN
        assert body["input"] == sentences[0].text == sentences[0].raw == ORIGINAL
    assert sum(p in {"/v1/speech", "/tts", "/v1/audio/speech"} for p, _ in calls) == 2


def test_unspoken_marks_finish_locally_without_a_provider_or_an_audio_error(provider):
    calls = provider("index-tts", "v1")
    for marks in ("……", "——～！！？", "「」…", "🐈✨", "***", "<br/>"):
        head, pcm = desktop({"input": marks, "lang": "zh"})
        assert (head["status"], pcm) == (204, b"")
        assert "x-sample-rate" not in head["headers"]
    assert not calls


def test_length_never_discards_the_end_or_speaks_an_extra_turn(provider):
    calls = provider("index-tts", "v1")
    exact = "甲" * 1992 + "08:05，终。"
    assert len(exact) == 2000
    reply = TestClient(app).post("/api/tts/speech", json={"input": exact, "lang": "zh"})
    assert reply.status_code == 200 and reply.content == PCM
    sent = [data["text"] for url, data in calls if url == "/v1/speech"]
    assert (
        len(sent) == 1 and len(sent[0]) <= 2000 and sent[0].startswith("甲" * 1992) and sent[0].endswith("终。")
    )
    calls.clear()
    too_long = TestClient(app).post("/api/tts/speech", json={"input": exact + "尾", "lang": "zh"})
    assert too_long.status_code == 422
    assert not calls and "甲" not in too_long.text


def test_real_boundary_keeps_readings_and_bounds_post_mapping_length(provider):
    calls = provider("gpt-sovits", "v1")
    client = TestClient(app)
    reading = {"Miu": "小小咪呀"}
    exact = "文" * 1996 + "miu"
    ok = client.post("/api/tts/speech", json={"input": exact, "lang": "zh", "pronunciations": reading})
    assert ok.status_code == 200
    assert calls[-1][1]["text"] == exact and calls[-1][1]["pronunciations"] == reading
    calls.clear()
    too_long = client.post(
        "/api/tts/speech", json={"input": "文" + exact, "lang": "zh", "pronunciations": reading}
    )
    assert too_long.status_code == 422 and too_long.json() == {"detail": "speech.line_too_long"}
    assert all(path == "/v1/capabilities" for path, _ in calls)
    calls.clear()
    # Miu inside a filename never expands. A naive count would refuse this line.
    line = "文" * 1992 + "/miu.wav"
    assert len(line) == 2000
    assert (
        client.post(
            "/api/tts/speech", json={"input": line, "lang": "zh", "pronunciations": reading}
        ).status_code
        == 200
    )
    assert calls[-1][1]["text"] == line


def test_no_dictionary_rewrite_or_length_penalty_on_legacy(provider):
    calls = provider("index-tts", "legacy")
    line = "文" * 1997 + "miu"
    reply = TestClient(app).post(
        "/api/tts/speech",
        json={
            "input": line,
            "lang": "zh",
            "pronunciations": {"miu": "小小咪呀"},
        },
    )
    assert reply.status_code == 200 and calls[-1][1]["input"] == line


def test_reading_growth_can_use_a_compact_representation_without_splitting(provider):
    calls = provider("index-tts", "v1")
    line = "文" * 1991 + "Miu，30%"
    response = TestClient(app).post(
        "/api/tts/speech",
        json={
            "input": line,
            "lang": "zh",
            "pronunciations": {"Miu": "小小咪呀"},
        },
    )
    assert response.status_code == 200
    text = [body["text"] for path, body in calls if path == "/v1/speech"]
    assert text == [line]


def test_punctuation_only_http_is_not_a_failed_synthesis(monkeypatch):
    monkeypatch.setattr(tts, "_cfg", lambda: pytest.fail("Must not even open a speech configuration"))
    client = TestClient(app)
    for text in ["……", "——", "🤭", "***", "——……！？", "「！」", "<br>"]:
        reply = client.post("/api/tts/speech", json={"input": text, "lang": "zh"})
        assert reply.status_code == 204 and not reply.content
        assert "x-sample-rate" not in reply.headers
        assert reply.headers["cache-control"] == "no-store"
    assert client.post("/api/tts/speech", json={"input": "  "}).status_code == 400


@pytest.mark.parametrize("lang,reading", [("zh", "默默"), ("ja", "モモ")])
@pytest.mark.parametrize(
    "text,spoken",
    [
        ("\x60momo --version\x60", "\x60momo --version\x60"),
        ("--name=momo", "--name=momo"),
        ("momo[0]", "momo[0]"),
        ("import momo.config", "import momo.config"),
        ("momo 和 \x60momo --help\x60", "{name} 和 \x60momo --help\x60"),
    ],
)
def test_literal_name_is_not_rewritten_by_the_gateway_dictionary(provider, lang, reading, text, spoken):
    calls = provider("index-tts", "v1")
    source = {"input": text, "lang": lang, "pronunciations": {"momo": reading}}
    head, pcm = desktop(source)
    assert head["status"] == 200 and pcm == PCM
    payload = calls[-1][1]
    assert "pronunciations" not in payload
    assert payload["text"] == spoken.format(name=reading)
    assert source["pronunciations"] == {"momo": reading}


def test_preserve_gateway_readings_for_ordinary_dialogue_and_protected_urls(provider):
    calls = provider("index-tts", "v1")
    request = {
        "input": "momo——你好，见 https://example.test/momo。",
        "lang": "zh",
        "pronunciations": {"momo": "默默"},
    }
    head, _ = desktop(request)
    assert head["status"] == 200
    payload = calls[-1][1]
    assert payload["text"] == "momo，你好，见 https://example.test/momo。"
    assert payload["pronunciations"] == request["pronunciations"]


@pytest.mark.parametrize(
    "clause,short",
    [
        ("温度比昨天同期又高出了3~5%，", "温度比昨天同期又高出了3到5%，"),
        ("温度比昨天同期又高3~5%，", "温度比昨天同期又高3到5%，"),
        ("5%。", "5%。"),
    ],
)
def test_long_passages_do_not_exceed_gateway_phrase_budget_after_expansion(provider, clause, short):
    calls = provider("gpt-sovits", "v1")
    original = clause * 65
    head, _ = desktop({"input": original, "lang": "zh"})
    assert head["status"] == 200
    sent = [obj["text"] for path, obj in calls if path == "/v1/speech"]
    assert len(sent) == 1 and len(sent[0]) <= len(original)
    assert sent[0] == (short * 65).rstrip("，")
