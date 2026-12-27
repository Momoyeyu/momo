"""Profile lifetime shared by the native process and standalone HTTP server."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from ..core import embed, qq_media, state
from ..core.data_lock import DataDirectoryLock
from ..core.mcp import hub
from . import extend, intro, memory, pi_transport, state as preferences
from .channel_processing import process_channel
from .coordinator import Coordinator
from .tts_sessions import sessions


@asynccontextmanager
async def running(coordinator: Coordinator):
    # Load each built-in activity's revocation handler before opening a profile.
    from . import browser, computer, minecraft, native_control  # noqa: F401

    ownership = DataDirectoryLock(state.DATA_DIR)
    ownership.acquire()
    try:
        intro.initialize()
        qq_media.start()
        await asyncio.to_thread(coordinator.start, process_channel)
        try:
            embed.start()
            preferences.migrate_legacy_services()
            await asyncio.to_thread(extend.configure, state.load()["settings"]["extensions"])
            memory.schedule_index()
            async with sessions.running():
                yield
        finally:
            try:
                await asyncio.to_thread(qq_media.shutdown)
                await asyncio.to_thread(embed.shutdown)
                await asyncio.to_thread(coordinator.close)
            finally:
                await asyncio.to_thread(pi_transport.shutdown)
                await asyncio.to_thread(memory.shutdown_index)
                hub.close()
    finally:
        ownership.release()
