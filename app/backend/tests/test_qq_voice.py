"""Synthetic audio. Exercise the same module used for QQ send and on-demand fetch."""
import base64
import io
import wave

import av
import pytest

from app.services import dialogue_input, social_media
from app.services.social import social
from conftest import configured_native_social


def clip(fmt, codec):
    dest = io.BytesIO()
    with av.open(dest, "w", format=fmt) as container:
        stream = container.add_stream(codec, rate=48000)
        stream.layout = "stereo"
        frame = av.AudioFrame(format="s16", layout="stereo", samples=24000)
        frame.sample_rate = 48000
        frame.planes[0].update(b"\x02\x10\x04\x01" * frame.samples)
        for packet in [*stream.encode(frame), *stream.encode(None)]:
            container.mux(packet)
    return dest.getvalue()


@pytest.mark.parametrize("fmt,codec,mime", [
    ("mp3", "libmp3lame", "audio/mpeg"), ("ogg", "libopus", "audio/ogg"), ("wav", "pcm_s16le", "audio/wav"),
])
def test_stereo_recording_enters_asr_and_remains_a_downloadable_file(monkeypatch, fmt, codec, mime):
    configured_native_social(social)
    data = clip(fmt, codec)
    pcm = dialogue_input.pcm_bytes(data, mime)
    assert 15600 <= len(pcm) <= 16800 and any(pcm)
    monkeypatch.setattr(dialogue_input, "transcribe", lambda audio, lang: "hello" if pcm == audio else "")
    grant = dict(social_media.binding(), peerId="20002", params={"messageId": "10", "elementId": "1"})
    row = social_media.store_result({"name": "clip." + fmt, "mime": mime,
                                     "dataBase64": base64.b64encode(data).decode()}, audience="friend", expected=grant)
    assert row["transcript"] == "hello"
    assert base64.b64decode(social_media.payload(row["mediaId"], audience="friend")["dataBase64"]) == data


def test_invalid_media_is_not_treated_as_speech():
    for data, mime in ((b"#EXTM3U\nhttps://example.org/voice", "audio/mpeg"),
                       (b"OggSbroken", "audio/ogg"), (b"x", "audio/x-momo-pcm16")):
        with pytest.raises(ValueError):
            dialogue_input.pcm_bytes(data, mime)
    recording = io.BytesIO()
    with wave.open(recording, "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", ""))
        audio.writeframes(bytes(121*8000*2))
    with pytest.raises(ValueError):
        dialogue_input.pcm_bytes(recording.getvalue(), "audio/wav")


RECORDINGS = [
    ("mp3", "libmp3lame", "audio/mpeg"),
    ("ogg", "libopus", "audio/ogg"),
    ("wav", "pcm_s16le", "audio/wav"),
    ("flac", "flac", "audio/flac"),
    ("adts", "aac", "audio/aac"),
    ("ipod", "aac", "audio/mp4"),
]


@pytest.mark.parametrize("fmt,codec,mime", RECORDINGS)
def test_voice_as_a_generic_qq_file_keeps_the_original_bytes_and_can_reply(monkeypatch, fmt, codec, mime):
    from app.services import qq_audio

    configured_native_social(social)
    data = clip(fmt, codec)
    raw = base64.b64encode(data).decode()
    calls = []
    monkeypatch.setattr(dialogue_input, "transcribe", lambda pcm, _: calls.append(pcm) or "short voice")
    grant = dict(social_media.binding(), peerId="20002", params={"messageId": "10", "elementId": "1"})
    row = social_media.store_result({"name": "录音.bin", "mime": "application/octet-stream", "dataBase64": raw},
                                    audience="friend", expected=grant)
    assert row["transcript"] == "short voice" and row["mime"] == mime
    assert len(calls) == 1 and 15000 <= len(calls[0]) < 19000
    stored = social_media.payload(row["mediaId"], audience="friend", expected=grant)
    assert stored == {"name": "录音.bin", "mime": mime, "dataBase64": raw}
    assert qq_audio.voice_part(stored)["type"] == "voice"


def test_a_misleading_file_name_does_not_start_transcription(monkeypatch):
    configured_native_social(social)
    monkeypatch.setattr(dialogue_input, "transcribe", lambda *_: pytest.fail("Not a recording"))
    grant = dict(social_media.binding(), peerId="20002", params={"messageId": "10", "elementId": "1"})
    for name, raw in [("demo.mp3", b"#EXTM3U\nhttps://example.test/voice"), ("x.wav", b"bad"),
                      ("test.flac", b"fLaCtruncated"), ("tip.mp4", b"not a video")]:
        encoded = base64.b64encode(raw).decode()
        row = social_media.store_result({"name": name, "mime": "application/octet-stream", "dataBase64": encoded},
                                        audience="friend", expected=grant)
        assert "transcript" not in row and "sampleSeconds" not in row and row["mime"] == "application/octet-stream"
        assert social_media.payload(row["mediaId"], audience="friend")["dataBase64"] == encoded


@pytest.mark.parametrize("name, mime, expected", [
    ("recording.m4a", "audio/x-m4a", "audio/mp4"),
    ("recording.flac", "audio/x-flac", "audio/flac"),
    ("recording.aac", "audio/x-aac", "audio/aac"),
])
def test_new_recordings_can_be_added_without_granting_proactive_contact(name, mime, expected):
    from fastapi.testclient import TestClient
    from app.main import app

    configured_native_social(social)
    response = TestClient(app).post('/api/social/accounts/qq/media', files={'file': (name, b'private', mime)})
    assert response.status_code == 200 and response.json()['mime'] == expected
    assert not social._account('qq')['permissions']['proactive']
