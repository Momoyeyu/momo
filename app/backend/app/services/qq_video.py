"""Bounded, in-memory MP4 covers and chronological QQ previews."""

import base64
from contextlib import contextmanager
import io
import math
from itertools import islice

import av

MAX_BYTES = 10 * 1024 * 1024
MAX_PIXELS = 16_777_216
SAMPLE_PIXEL_BUDGET = 96_000_000
CODECS = {"h264", "hevc", "mpeg4", "av1", "vp9", "mjpeg"}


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
        image = frame.to_image()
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
            image = frame.to_image()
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


def pack_video(media: dict, *, native_cover=True) -> dict:
    if media.get('mime') != 'video/mp4':
        raise ValueError('Select an MP4 attachment to send as QQ video')
    info = inspect_mp4(base64.b64decode(media['dataBase64'], validate=True), native_cover=native_cover)
    return {'type':'video', **media, 'width':info['width'], 'height':info['height'],
            'duration':info['duration'] if native_cover else max(1,round(info['duration'])),
            'thumbBase64':base64.b64encode(info['thumbnail']).decode('ascii')}
