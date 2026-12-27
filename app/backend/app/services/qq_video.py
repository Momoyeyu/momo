"""QQ media operations. The coordinator owns dispatch and sends only bytes to the decoder."""

import base64

from ..core import qq_media


def _check(data):
    if not 12 <= len(data) <= qq_media.MAX_BYTES or data[4:8] != b"ftyp":
        raise ValueError("Expected an MP4 video")


def mp4_type(data: bytes) -> str | None:
    try:
        _check(data)
        info, _ = qq_media.read("mp4_type", data)
        return info.get("mime")
    except ValueError:
        return None


def inspect_mp4(data: bytes, *, native_cover=False) -> dict:
    _check(data)
    info, image = qq_media.read("cover" if native_cover else "legacy_cover", data)
    return {**info, "thumbnail": image}


def sample_mp4(data: bytes) -> dict:
    _check(data)
    info, image = qq_media.read("sample", data)
    return {**info, "thumbnail": image}


def pack_video(media: dict, *, native_cover=True) -> dict:
    if media.get('mime') != 'video/mp4':
        raise ValueError('Select an MP4 attachment to send as QQ video')
    info = inspect_mp4(base64.b64decode(media['dataBase64'], validate=True), native_cover=native_cover)
    return {'type':'video', **media, 'width':info['width'], 'height':info['height'],
            'duration':info['duration'] if native_cover else max(1,round(info['duration'])),
            'thumbBase64':base64.b64encode(info['thumbnail']).decode('ascii')}
