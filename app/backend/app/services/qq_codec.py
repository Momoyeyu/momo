"""Private decoder entry. No paths, credentials, SDK calls or Python objects on the wire."""

from contextlib import contextmanager
import io
import math
import os
import sys
from itertools import islice

import av

from ..core.qq_media import MAX_BYTES, MAX_PCM, RATE, read_frame, write_frame

MAX_PIXELS = 16_777_216
SAMPLE_PIXEL_BUDGET = 96_000_000
CODECS = {"h264", "hevc", "mpeg4", "av1", "libdav1d", "vp9", "mjpeg"}


def _open(data: bytes):
    if not 12 <= len(data) <= MAX_BYTES or data[4:8] != b"ftyp":
        raise ValueError("Expected an MP4 video")
    return av.open(io.BytesIO(data), format="mp4", options={
        "enable_drefs": "0", "use_absolute_path": "0", "protocol_whitelist": "pipe",
    })


def mp4_type(data: bytes) -> str | None:
    """MP4 and M4A share a container. A cover image alone is not a video track."""
    try:
        with _open(data) as container:
            if any(not track.disposition & av.stream.Disposition.attached_pic for track in container.streams.video):
                return "video/mp4"
            if container.streams.audio:
                return "audio/mp4"
    except (av.FFmpegError, OSError, ValueError, OverflowError, ZeroDivisionError):
        return None
    return None


@contextmanager
def _track(data: bytes):
    try:
        with _open(data) as container:
            stream = next((track for track in container.streams.video
                           if not track.disposition & av.stream.Disposition.attached_pic), None)
            if stream is None or stream.codec_context.name not in CODECS:
                raise ValueError("Unsupported MP4 video track")
            width, height = stream.width, stream.height
            if min(width, height) < 1 or max(width, height) > 8192 or width * height > MAX_PIXELS:
                raise ValueError("Unsupported QQ video dimensions")
            duration = (float(stream.duration * stream.time_base) if stream.duration and stream.time_base
                        else float(container.duration or 0) / av.time_base)
            if not math.isfinite(duration) or not 0 < duration <= 86400:
                raise ValueError("Invalid QQ video duration")
            stream.thread_count = 1
            yield container, stream, duration
    except (av.FFmpegError, OSError, OverflowError, ZeroDivisionError) as exc:
        raise ValueError("QQ video could not be decoded") from exc


def _frames(container, stream, width, height, budget):
    # Bound both the number of packets and decoded pixels for each seek.
    for packet in islice(container.demux(stream), min(64, budget + 8)):
        for frame in packet.decode():
            if frame.width != width or frame.height != height:
                raise ValueError("Video dimensions changed")
            yield frame
            budget -= 1
            if budget <= 0:
                return


def _encoded(image, *, native=False):
    buffer = io.BytesIO()
    if native:
        image.save(buffer, format="PNG")
    else:
        image.save(buffer, format="JPEG", quality=82)
    return buffer.getvalue()


def inspect_mp4(data: bytes, *, native_cover=False) -> dict:
    """The native send operation needs one cover, never a storyboard."""
    with _track(data) as (container, stream, duration):
        width, height = stream.width, stream.height
        frame = next(_frames(container, stream, width, height, 1), None)
        if frame is None:
            raise ValueError("QQ video has no decodable first frame")
        image = frame.to_image(threads=1)
        image.thumbnail((384, 384) if native_cover else (640, 640))
        return {"width": width, "height": height, "duration": duration,
                "thumbnail": _encoded(image, native=native_cover)}


def sample_mp4(data: bytes) -> dict:
    """One image slot for up to three frames. Labels report decoded PTS, not seek targets."""
    from PIL import Image

    with _track(data) as (container, stream, duration):
        width, height = stream.width, stream.height
        budget = max(1, min(64, SAMPLE_PIXEL_BUDGET // (width * height * 3)))
        start = stream.start_time or 0
        samples = []
        for fraction in (0, 0.5, 0.9):
            target = fraction * duration
            if target:
                if not stream.time_base:
                    break
                try:
                    container.seek(start + int(target / stream.time_base), stream=stream, backward=True)
                except (av.FFmpegError, OSError, ValueError):
                    break  # An unseekable clip may still have a readable cover.
            selected = None
            for frame in _frames(container, stream, width, height, budget):
                at = float((frame.pts - start) * stream.time_base) if (
                    frame.pts is not None and stream.time_base) else None
                if at is not None and (not math.isfinite(at) or at < -0.01 or at > duration + 0.1):
                    continue
                if at is None and (target or samples):
                    break
                selected = frame, max(0.0, at) if at is not None else None
                if at is None or at >= target:
                    break
            if not selected:
                continue
            frame, at = selected
            if samples and (at is None or samples[-1][0] is None or at <= samples[-1][0]):
                continue
            image = frame.to_image(threads=1)
            image.thumbnail((336, 336))
            samples.append((at, image))
            if at is None:
                break
        if not samples:
            raise ValueError("No readable QQ video samples")

        strip = Image.new("RGB", (sum(image.width for _, image in samples),
                                  max(image.height for _, image in samples)), "black")
        offset = 0
        for _, image in samples:
            strip.paste(image, (offset, 0))
            offset += image.width
        return {"duration": round(duration, 3),
                "sampleSeconds": [round(at, 3) if at is not None else None for at, _ in samples],
                "thumbnail": _encoded(strip)}


def _resample(data, fmt, *, video=False):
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


_AUDIO_FORMATS = {"mp3", "ogg", "flac", "aac", "wav", "mp4"}


def _decode(op, data):
    if op == "mp4_type":
        return {"mime": mp4_type(data)}, b""
    if op in ("cover", "legacy_cover", "sample"):
        info = sample_mp4(data) if op == "sample" else inspect_mp4(data, native_cover=op == "cover")
        image = info.pop("thumbnail")
        return info, image
    if op == "video_speech":
        return {}, _resample(data, "mp4", video=True)
    if op in _AUDIO_FORMATS:
        return {}, _resample(data, op)
    raise ValueError("Unknown media operation")


def serve() -> int:
    """Use framed bytes. Reject invalid framing rather than reading at the wrong offset."""
    with os.fdopen(os.dup(sys.stdout.fileno()), "wb") as output:
        os.dup2(sys.stderr.fileno(), sys.stdout.fileno())
        while True:
            try:
                request, data = read_frame(sys.stdin.buffer, MAX_BYTES)
            except EOFError:
                return 0
            except (ValueError, RecursionError):
                return 2
            if set(request) != {"op"} or not isinstance(request["op"], str) or not data:
                return 2
            try:
                fields, body = _decode(request["op"], data)
                if len(body) > MAX_PCM:
                    raise ValueError("Media result too large")
            except (ValueError, OSError, OverflowError, av.FFmpegError):
                fields, body = {"error": "UNREADABLE"}, b""
            write_frame(output, fields, body)
            del data, body
