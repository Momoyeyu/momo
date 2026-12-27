"""Normalize QQ speech in memory. Ordinary file attachments keep their original bytes."""

import base64
import io
import wave

from ..core import qq_media
from ..core.qq_media import MAX_PCM, RATE

AUDIO_TYPES = {"audio/wav", "audio/x-wav", "audio/mpeg", "audio/ogg", "audio/flac", "audio/aac", "audio/mp4"}
_FORMATS = {"audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/flac": "flac", "audio/aac": "aac"}


def recording_type(data: bytes) -> str | None:
    """Select a bounded decoder by signature, never by the sender's filename."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        return "audio/wav"
    if data.startswith(b"OggS"):
        return "audio/ogg"
    if data.startswith(b"fLaC"):
        return "audio/flac"
    if data.startswith(b"ID3"):
        return "audio/mpeg"
    if len(data) >= 7 and data[0] == 0xff:
        if data[1] & 0xf6 == 0xf0:  # ADTS
            return "audio/aac"
        if data[1] & 0xe6 == 0xe2:  # MPEG Layer III
            return "audio/mpeg"
    return None


def video_speech(data: bytes) -> bytes:
    """A local, explicit QQ attachment read can also request the speech track."""
    if not 12 <= len(data) <= qq_media.MAX_BYTES or data[4:8] != b"ftyp":
        raise ValueError("Expected MP4 attachment")
    return qq_media.read("video_speech", data)[1]


def pcm_bytes(data: bytes, mime: str) -> bytes:
    if not data or len(data) > qq_media.MAX_BYTES:
        raise ValueError("Invalid audio size")
    if mime == "audio/x-momo-pcm16":
        pcm = data
    elif (kind := recording_type(data)) == "audio/wav":
        # Preserve samples exactly when QQ or the player supplies our native format.
        try:
            with wave.open(io.BytesIO(data)) as source:
                if source.getnframes() > source.getframerate() * 120:
                    raise ValueError("Voice exceeds 120 seconds")
                if (source.getnchannels(), source.getsampwidth(), source.getframerate()) == (1, 2, RATE):
                    pcm = source.readframes(source.getnframes())
                    if len(pcm) != source.getnframes() * 2:
                        raise ValueError("Incomplete PCM WAV")
                else:
                    pcm = qq_media.read("wav", data)[1]
        except (wave.Error, EOFError) as error:
            raise ValueError("Invalid PCM WAV") from error
    elif kind in _FORMATS:
        pcm = qq_media.read(_FORMATS[kind], data)[1]
    elif len(data) >= 12 and data[4:8] == b"ftyp":
        pcm = qq_media.read("mp4", data)[1]
    else:
        raise ValueError("Unsupported audio format")
    if not pcm or len(pcm) % 2 or len(pcm) > MAX_PCM:
        raise ValueError("Invalid voice length")
    return pcm


def wav_bytes(pcm: bytes) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        wav.writeframes(pcm)
    return out.getvalue()


def voice_part(media: dict) -> dict:
    data = base64.b64decode(media["dataBase64"], validate=True)
    pcm = pcm_bytes(data, media["mime"])
    return {"type": "voice", "dataBase64": base64.b64encode(wav_bytes(pcm)).decode("ascii")}
