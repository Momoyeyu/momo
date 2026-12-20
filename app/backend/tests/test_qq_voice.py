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
