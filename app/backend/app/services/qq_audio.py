"""Normalize QQ speech in memory. Ordinary file attachments keep their original bytes."""

import base64
import io
import wave

RATE = 16000
MAX_PCM = 120 * RATE * 2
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


def _resample(data, fmt, *, video=False):
    import av

    output = bytearray()

    def append(frames):
        for frame in frames:
            size = 2 * frame.samples
            if len(output) + size > MAX_PCM:
                raise ValueError("Voice exceeds 120 seconds")
            # Decoder planes can contain alignment padding after the samples.
            output.extend(memoryview(frame.planes[0])[:size])

    try:
        options = {"protocol_whitelist": "pipe"}
        if fmt == "mp4":
            options.update(enable_drefs="0", use_absolute_path="0")
        with av.open(io.BytesIO(data), format=fmt, options=options) as container:
            if video and not container.streams.audio:
                return b""
            if not video and any(not s.disposition & av.stream.Disposition.attached_pic for s in container.streams.video):
                raise ValueError("Expected an audio recording")
            if len(container.streams.audio) != 1:
                raise ValueError("Expected one audio track")
            stream = container.streams.audio[0]
            if (stream.codec_context.name not in {"mp3", "mp3float", "aac", "flac", "vorbis", "opus", "libopus",
                                                   "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_f32le", "pcm_u8"}
                    or not 8000 <= (stream.rate or 0) <= 96000 or not 1 <= len(stream.layout.channels) <= 2):
                raise ValueError("Unsupported speech encoding")
            if stream.duration and stream.time_base and stream.duration * stream.time_base > 120:
                raise ValueError("Voice exceeds 120 seconds")
            stream.thread_count = 1
            resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
            for frame in container.decode(stream):
                append(resampler.resample(frame))
            append(resampler.resample(None))
    except (av.FFmpegError, OSError, OverflowError, ZeroDivisionError) as error:
        raise ValueError("Unable to decode QQ audio") from error
    if not output:
        raise ValueError("No decodable audio samples")
    return bytes(output)


def video_speech(data: bytes) -> bytes:
    """A local, explicit QQ attachment read can also request the speech track."""
    if not 12 <= len(data) <= 10 * 1024 * 1024 or data[4:8] != b"ftyp":
        raise ValueError("Expected MP4 attachment")
    return _resample(data, "mp4", video=True)


def pcm_bytes(data: bytes, mime: str) -> bytes:
    if not data or len(data) > 10 * 1024 * 1024:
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
                    pcm = _resample(data, "wav")
        except (wave.Error, EOFError) as error:
            raise ValueError("Invalid PCM WAV") from error
    elif kind in _FORMATS:
        pcm = _resample(data, _FORMATS[kind])
    elif len(data) >= 12 and data[4:8] == b"ftyp":
        pcm = _resample(data, "mp4")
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
