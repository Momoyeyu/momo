"""FastAPI 入口：CORS（localhost vite）+ api/ 下各 router 挂载。

运行：uv run uvicorn app.main:app --port 7821
"""

from __future__ import annotations

from contextlib import asynccontextmanager
import os
from .core.desktop_auth import DesktopAuth, allowed_origins
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from .services import memory, state as state_service, extend
from .core.state import load as load_state
from .services.coordinator import runtime
from .services.channel_processing import process_channel
from .api import (
    resources,
    onboarding,
    live2d,
    asr,
    chat,
    checkpoints,
    phone,
    extensions,
    memories,
    mods,
    state,
    tts,
)


@asynccontextmanager
async def lifespan(app: FastAPI):
    from .core.data_lock import DataDirectoryLock
    from .core.state import DATA_DIR
    from .services.tts_sessions import sessions
    ownership = DataDirectoryLock(DATA_DIR)
    ownership.acquire()
    try:
        from .services import intro as intro_service
        intro_service.initialize()
        await __import__("asyncio").to_thread(runtime.start, process_channel)
        try:
            state_service.migrate_legacy_services()
            await __import__("asyncio").to_thread(
                extend.configure, load_state()["settings"]["extensions"]
            )
            memory.schedule_index()
            async with sessions.running():
                yield
        finally:
            from .services import pi_transport
            try:
                await __import__("asyncio").to_thread(runtime.close)
            finally:
                await __import__("asyncio").to_thread(pi_transport.shutdown)
            memory.shutdown_index()
            from .core.mcp import hub

            hub.close()
    finally:
        ownership.release()


app = FastAPI(title="momo-web backend", lifespan=lifespan)

app.include_router(state.router)
app.include_router(memories.router)
app.include_router(mods.router)
app.include_router(checkpoints.router)
app.include_router(phone.router)
app.include_router(extensions.router)
app.include_router(chat.router)
app.include_router(asr.router)
app.include_router(tts.router)

app.include_router(live2d.router)

app.include_router(onboarding.router)
from .api import meeting

app.include_router(meeting.router)

app.include_router(resources.router)


@app.get("/api/health")
def health():
    return {"ok": True}


from .api import probe

app.include_router(probe.router)
from .api import archive

app.include_router(archive.router)

from .api import social

app.include_router(social.router)

from .core.maintenance import DataMaintenance

app.add_middleware(DataMaintenance)
# 本地开发：放行任意 localhost/127.0.0.1 端口（vite 默认 5173）
app.add_middleware(
    CORSMiddleware,
    allow_origins=sorted(allowed_origins())
    if os.environ.get("MOMO_DESKTOP_TOKEN")
    else [],
    allow_origin_regex=None
    if os.environ.get("MOMO_DESKTOP_TOKEN")
    else r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Sample-Rate", "X-Momo-Generation", "X-Momo-Settings-Revision"],
)
app.add_middleware(DesktopAuth)

from .api import social_media
app.include_router(social_media.router)

from .api import intro
app.include_router(intro.router)

from .api import vision
app.include_router(vision.router)

from .api import computer
app.include_router(computer.router)

from .api import browser
app.include_router(browser.router)

from .api import minecraft
app.include_router(minecraft.router)

from .api import activities
app.include_router(activities.router)
from .api import native_control
app.include_router(native_control.router)

from .api import app_permissions
app.include_router(app_permissions.router)
