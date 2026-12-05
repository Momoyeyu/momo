import io

import pytest


def test_reads_real_mp4_frame_and_duration_from_bytes():
    import av
    from PIL import Image
    from app.services.qq_video import inspect_mp4

    buf = io.BytesIO()
    with av.open(buf, 'w', format='mp4') as container:
        stream = container.add_stream('mpeg4', rate=5)
        stream.width, stream.height, stream.pix_fmt = 48, 32, 'yuv420p'
        for _ in range(5):
            frame = av.VideoFrame.from_image(Image.new('RGB', (48, 32), 'red'))
            container.mux(stream.encode(frame))
        container.mux(stream.encode())
    info = inspect_mp4(buf.getvalue())
    assert (info['width'], info['height']) == (48, 32)
    assert info['duration'] == pytest.approx(1)
    with Image.open(io.BytesIO(info['thumbnail'])) as cover:
        assert cover.format == 'JPEG'
        red, green, _ = cover.getpixel((10, 10))
        assert red > 200 and green < 40


def test_rejects_non_video_and_truncated_container():
    from app.services.qq_video import inspect_mp4
    for sample in (b'not a movie', b'\x00\x00\x00\x18ftypisom' + bytes(16)):
        with pytest.raises(ValueError):
            inspect_mp4(sample)


def test_native_video_uses_png_cover_and_preserves_fractional_duration():
    import base64
    from pathlib import Path
    from app.services.qq_video import pack_video
    data = (Path(__file__).parent / 'fixtures/qq-color-pattern.mp4').read_bytes()
    packed = pack_video({'mime':'video/mp4','name':'clip.mp4','dataBase64':base64.b64encode(data).decode()})
    assert base64.b64decode(packed['thumbBase64']).startswith(b'\x89PNG\r\n\x1a\n')
    assert packed['duration'] == 0.5
