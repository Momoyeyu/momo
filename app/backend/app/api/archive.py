"""Bounded backup transport shared by the desktop pipe and Web API."""
import asyncio
from contextlib import ExitStack, suppress
import os
from typing import BinaryIO

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse

from ..services import archive
from ..services.coordinator import runtime

router = APIRouter()


class _Download(StreamingResponse):
    """Own the temporary ZIP even when the client disconnects before the first byte."""

    def __init__(self, stream: BinaryIO):
        self.stream = stream
        size = stream.seek(0, os.SEEK_END)
        stream.seek(0)
        super().__init__(self._chunks(), media_type="application/zip", headers={
            "Content-Disposition": 'attachment; filename="momo-data.zip"',
            "Content-Length": str(size),
            "Cache-Control": "no-store",
        })

    def _chunks(self):
        with self.stream:
            while data := self.stream.read(archive.CHUNK_SIZE):
                yield data

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.stream.close()


@router.get("/api/data/export")
def export_data():
    try:
        stream = archive.export_file()
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    try:
        return _Download(stream)
    except BaseException:
        stream.close()
        raise


async def _run_io(operation, *args):
    # An asyncio cancellation cannot stop a thread mid-write or mid-swap.
    # Keep its input and the maintenance barrier alive through completion.
    work = asyncio.create_task(asyncio.to_thread(operation, *args))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        while not work.done():
            with suppress(asyncio.CancelledError, Exception):
                await asyncio.shield(work)
        if not work.cancelled():
            work.exception()  # The caller cancelled, but the thread may also have failed.
        raise


async def _upload(request: Request, operation):
    with archive.temporary_file() as stream:
        total = buffered = 0
        chunks = []
        async for chunk in request.stream():
            if not chunk:
                continue
            total += len(chunk)
            if total > archive.LIMIT:
                raise HTTPException(413, "Archive exceeds size limit")
            # Batch immutable frames without joining them into another large byte string.
            chunks.append(chunk)
            buffered += len(chunk)
            if buffered >= 1024 * 1024 or len(chunks) == 64:
                await _run_io(stream.writelines, chunks)
                chunks.clear()
                buffered = 0

        def process():
            stream.writelines(chunks)
            chunks.clear()
            return operation(stream)

        try:
            result = await _run_io(process)
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(400, "Invalid or incompatible data archive") from None
    if result is not None:
        return {"ok": True, "verifiedAvatars": result}
    return {"ok": True}


def _restore(stream: BinaryIO):
    # Release the runtime barrier before the renderer gets success and reloads.
    with ExitStack() as stack:
        if runtime.started:
            try:
                stack.enter_context(runtime.maintenance())
            except Exception:
                raise HTTPException(409, "Could not safely pause runtime for restore") from None
        archive.import_data(stream)


@router.post("/api/data/import")
async def import_data(request: Request):
    from ..services.tts_protocol import clear_connections
    from ..services.tts_sessions import sessions
    try:
        return await _upload(request, _restore)
    finally:
        # Drop the old profile's credentials, registration handles and script.
        # The session manager drains the outgoing lease on its own connection.
        clear_connections()
        sessions.wake()


@router.post("/api/data/validate")
async def validate_data(request: Request):
    return await _upload(request, archive.verify_file)
