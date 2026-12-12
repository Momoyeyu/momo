"""Validated request handlers shared by both transports."""

from fastapi import FastAPI
from . import (
    activities,
    app_permissions,
    archive,
    asr,
    browser,
    chat,
    checkpoints,
    computer,
    extensions,
    intro,
    live2d,
    meeting,
    memories,
    minecraft,
    mods,
    native_control,
    onboarding,
    phone,
    probe,
    resources,
    social,
    social_media,
    state,
    tts,
    vision,
)


def health():
    return {"ok": True}


def routes(*, lifespan=None, docs=True):
    app = FastAPI(
        title="momo-web backend", lifespan=lifespan, openapi_url="/openapi.json" if docs else None
    )
    for feature in (
        state,
        memories,
        mods,
        checkpoints,
        phone,
        extensions,
        chat,
        asr,
        tts,
        live2d,
        onboarding,
        meeting,
        resources,
        probe,
        archive,
        social,
        social_media,
        intro,
        vision,
        computer,
        browser,
        minecraft,
        activities,
        native_control,
        app_permissions,
    ):
        app.include_router(feature.router)
    app.get("/api/health")(health)
    return app
