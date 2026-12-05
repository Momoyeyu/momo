"""Inspect a size-bounded QQ MP4 in memory. The decoder receives no paths or URLs."""

import base64
import io
import math
from itertools import islice

import av


def inspect_mp4(data: bytes, *, native_cover=False) -> dict:
    if not 12 <= len(data) <= 10 * 1024 * 1024 or data[4:8] != b'ftyp':
        raise ValueError('Expected an MP4 video')
    try:
        with av.open(io.BytesIO(data), format='mp4',
                     options={'enable_drefs': '0', 'use_absolute_path': '0',
                              'protocol_whitelist': 'pipe'}) as container:
            stream = next(iter(container.streams.video), None)
            if stream is None or stream.disposition & av.stream.Disposition.attached_pic or stream.codec_context.name not in {
                'h264', 'hevc', 'mpeg4', 'av1', 'vp9', 'mjpeg',
            }:
                raise ValueError('Unsupported MP4 video track')
            width, height = stream.width, stream.height
            if min(width,height) < 1 or max(width,height) > 8192 or width * height > 16_777_216:
                raise ValueError('Unsupported QQ video dimensions')
            duration = (float(stream.duration * stream.time_base) if stream.duration and stream.time_base
                        else float(container.duration or 0) / av.time_base)
            if not math.isfinite(duration) or not 0 < duration <= 86400:
                raise ValueError('Invalid QQ video duration')
            stream.thread_count = 1
            for packet in islice(container.demux(stream), 64):
                frames = packet.decode()
                if frames:
                    frame = frames[0]
                    if frame.width != width or frame.height != height:
                        raise ValueError('Video dimensions changed')
                    image = frame.to_image()
                    image.thumbnail((384,384) if native_cover else (640,640))
                    buffer = io.BytesIO()
                    if native_cover:
                        image.save(buffer, format='PNG')
                    else:
                        image.save(buffer, format='JPEG', quality=80)
                    return {'width':width, 'height':height, 'duration':duration, 'thumbnail':buffer.getvalue()}
    except (av.FFmpegError, OSError, OverflowError) as exc:
        raise ValueError('QQ video could not be decoded') from exc
    raise ValueError('QQ video has no decodable first frame')


def pack_video(media: dict, *, native_cover=True) -> dict:
    if media.get('mime') != 'video/mp4':
        raise ValueError('Select an MP4 attachment to send as QQ video')
    info = inspect_mp4(base64.b64decode(media['dataBase64'], validate=True), native_cover=native_cover)
    return {'type':'video', **media, 'width':info['width'], 'height':info['height'],
            'duration':info['duration'] if native_cover else max(1,round(info['duration'])),
            'thumbBase64':base64.b64encode(info['thumbnail']).decode('ascii')}
