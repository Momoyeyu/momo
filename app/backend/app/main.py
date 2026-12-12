"""Standalone HTTP entrypoint. Run with uvicorn app.main:app --port 7821."""

from __future__ import annotations

from contextlib import asynccontextmanager
from fastapi.middleware.cors import CORSMiddleware
from .api.application import routes
from .services.profile import running
from .core.desktop_auth import DesktopAuth, allowed_origins, token
from .core.maintenance import DataMaintenance
from .services.coordinator import runtime


@asynccontextmanager
async def lifespan(_app):
    async with running(runtime):
        yield


app = routes(lifespan=lifespan)
app.add_middleware(DataMaintenance)
app.add_middleware(
    CORSMiddleware,
    allow_origins=sorted(allowed_origins()) if token() else [],
    allow_origin_regex=None if token() else r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Sample-Rate", "X-Momo-Generation", "X-Momo-Settings-Revision"],
)
app.add_middleware(DesktopAuth)
