"""Wire tests use actual streaming callbacks without a listener or the player's profile."""

import asyncio
import io
import struct

import pytest

from app.adapters.desktop import Exchange
from app.adapters.pipe import CHUNK_SIZE, MAX_HEADER, Pipe


class Fragmented(io.BytesIO):
    def readinto(self, buffer):
        return super().readinto(buffer[:3])


class RecordingPipe:
    def __init__(self):
        self.packets = []

    def send(self, frame, data=b""):
        self.packets.append((frame, bytes(data)))


def test_frame_decoder_preserves_binary_and_unicode_across_partial_reads():
    stream = Fragmented()
    pipe = Pipe(stream, stream)
    first = {"type": "request", "path": "/api/example/昵称"}
    payload = b"\x00\xff\r\n" * 3000
    pipe.send(first, payload)
    pipe.send({"type": "stop"})
    stream.seek(0)
    assert pipe.read()[:2] == (first, payload)
    assert pipe.read()[:2] == ({"type": "stop"}, b"")
    with pytest.raises(EOFError):
        pipe.read()


@pytest.mark.parametrize("header,body", [(0, 0), (MAX_HEADER + 1, 0), (20, CHUNK_SIZE + 1)])
def test_untrusted_frame_lengths_are_rejected_before_allocation(header, body):
    data = io.BytesIO(struct.pack(">II", header, body))
    with pytest.raises(ValueError):
        Pipe(data, io.BytesIO()).read()


def test_response_credits_bound_a_slow_reader_and_cancel_releases_the_producer():
    async def run():
        pipe = RecordingPipe()
        exchange = Exchange(pipe, {"type": "request", "id": 1, "path": "/api/chat"}, b"")

        async def stream(scope, receive, send):
            assert scope["method"] == "GET"
            await send(
                {"type": "http.response.start", "status": 200, "headers": [(b"x-sample-rate", b"24000")]}
            )
            await send({"type": "http.response.body", "body": b"x" * (CHUNK_SIZE * 6)})

        task = asyncio.create_task(exchange.run(stream))
        await asyncio.sleep(0)
        assert not task.done()
        assert len(pipe.packets) == 4
        assert pipe.packets[0][0]["headers"] == {"x-sample-rate": "24000"}
        assert "headers" not in pipe.packets[1][0]
        exchange.receive_frame({"type": "pull"}, b"")
        await asyncio.sleep(0)
        assert len(pipe.packets) == 5
        exchange.receive_frame({"type": "cancel"}, b"")
        await asyncio.wait_for(task, 1)
        assert len(pipe.packets) == 5

    asyncio.run(run())


def test_multipart_and_cancel_frames_are_requested_on_demand():
    async def run():
        pipe = RecordingPipe()
        header = {
            "type": "request",
            "id": 42,
            "method": "POST",
            "path": "/api/vision/images",
            "content-type": "multipart/form-data; boundary=sample",
            "upload": True,
        }
        exchange = Exchange(pipe, header, b"")

        async def upload(scope, receive, send):
            assert dict(scope["headers"])[b"content-type"] == header["content-type"].encode()
            first = await receive()
            assert first["more_body"] and first["body"] == b"first"
            assert (await receive())["type"] == "http.disconnect"

        task = asyncio.create_task(exchange.run(upload))
        await asyncio.sleep(0)
        assert pipe.packets == [({"id": 42, "type": "upload"}, b"")]
        exchange.receive_frame({"type": "body", "end": False}, b"first")
        await asyncio.sleep(0)
        assert len(pipe.packets) == 2
        exchange.disconnect()
        await asyncio.wait_for(task, 1)

    asyncio.run(run())


def test_microphone_overflow_notifies_the_renderer_and_discards_pcm():
    pipe = RecordingPipe()
    exchange = Exchange(pipe, {"type": "mic", "id": 13}, b"")
    for _ in range(70):
        exchange.receive_frame({"type": "pcm"}, b"\0\0")
    assert exchange.disconnected
    assert pipe.packets == [({"type": "closed", "id": 13, "code": 1013}, b"")]
    assert exchange.incoming.qsize() == 1


def test_incomplete_application_reply_cannot_strand_an_exchange():
    async def run():
        pipe = RecordingPipe()
        exchange = Exchange(pipe, {"type": "request", "id": 7, "path": "/api/health"}, b"")

        async def incomplete(scope, receive, send):
            await send({"type": "http.response.start", "status": 200})

        await exchange.run(incomplete)
        assert pipe.packets == [({"id": 7, "type": "failed"}, b"")]

    asyncio.run(run())
