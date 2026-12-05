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
