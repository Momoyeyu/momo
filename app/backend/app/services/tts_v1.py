"""momo-tts/v1 transport. The provider owns the voice model and all synthesis policy."""
from __future__ import annotations

import asyncio
import base64
import uuid
from contextlib import suppress
from pathlib import Path

import httpx

from .tts_protocol import (
    PROTOCOL, SPEECH_SECONDS, Endpoint, Registration, TtsError, connection, json_object, provider_error, sample_rate,
)


def _signature(ref: Path, transcript: str) -> tuple:
    # Upload replaces the file atomically. Track replacements and in-place edits
    # without hashing or base64-encoding the full recording on every sentence.
    stat = ref.stat()
    return (ref.name, stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns, transcript, "auto")


async def _register(
    client: httpx.AsyncClient, endpoint: Endpoint, ref: Path, transcript: str,
    *, missing: Registration | None = None,
) -> Registration:
    state = connection(endpoint)
    async with state.reference_lock:
        signature = _signature(ref, transcript)
        current = state.registration
        if current is not None and current is not missing and current.signature == signature:
            return current
        if current is missing:
            state.registration = None
        audio = await asyncio.to_thread(lambda: base64.b64encode(ref.read_bytes()).decode("ascii"))
        if signature != _signature(ref, transcript):
            raise TtsError("Speech reference changed during upload")
        payload = {"filename": ref.name, "audio_base64": audio, "language": "auto"}
        if transcript:
            payload["transcript"] = transcript
        response = await client.post(endpoint.base + "/v1/references", headers=endpoint.headers, json=payload)
        if not response.is_success:
            raise provider_error(response)
        identifier = json_object(response).get("reference_id")
        if not isinstance(identifier, str) or not identifier.strip():
            raise TtsError("Missing speech reference identifier")
        state.registration = Registration(signature, identifier)
        return state.registration


async def _cancel(client: httpx.AsyncClient, endpoint: Endpoint, request_id: str):
    # Delivery may race an upstream completion. Never replace the original
    # cancellation or failure with an error from this best-effort release.
    with suppress(httpx.HTTPError, TimeoutError):
        async with asyncio.timeout(1.5):
            await client.delete(endpoint.base + "/v1/requests/" + request_id, headers=endpoint.headers)


def _pcm_rate(response: httpx.Response) -> int:
    headers = response.headers
    media_type = headers.get("content-type", "").split(";")[0].strip().lower()
    if media_type != "audio/pcm" or headers.get("x-momo-protocol") != PROTOCOL:
        raise TtsError("speech.synthesis_failed")
    try:
        size = int(headers.get("content-length", "2"))
        if size <= 0 or size % 2:
            raise ValueError("Truncated PCM")
        return sample_rate(int(headers.get("x-sample-rate", "")))
    except (ValueError, TtsError) as error:
        raise TtsError("speech.synthesis_failed") from error


async def stream(
    client: httpx.AsyncClient, endpoint: Endpoint, text: str, language: str, ref: Path,
    transcript: str, intent: dict | None, pronunciations: dict | None,
):
    state = connection(endpoint)
    state.speech_started = asyncio.get_running_loop().time()
    reference = await _register(client, endpoint, ref, transcript)
    if state.warming:
        # The lease owns this task. Interrupting an utterance must not tear
        # down a warm-up shared by the next one.
        await asyncio.shield(state.warming)
    payload = {"text": text, "language": language, "timeout_ms": SPEECH_SECONDS * 1000}
    if intent:
        payload["intent"] = intent
    if pronunciations:
        payload["pronunciations"] = pronunciations

    # A missing registration is the sole retryable case. It precedes synthesis,
    # so a transport failure, rate limit or rejected voice can never speak twice.
    for attempt in range(2):
        request_id = str(uuid.uuid4())
        payload.update(request_id=request_id, reference_id=reference.identifier)
        active = True
        try:
            async with client.stream(
                "POST", endpoint.base + "/v1/speech", json=payload, headers=endpoint.headers,
            ) as response:
                if response.status_code != 200:
                    active = False
                    await response.aread()
                    failure = provider_error(response)
                    if response.status_code == 404 and not attempt and str(failure) == "speech.reference_missing":
                        reference = await _register(client, endpoint, ref, transcript, missing=reference)
                        continue
                    raise failure

                rate = _pcm_rate(response)
                started = False
                pending = b""
                async for block in response.aiter_bytes():
                    if not block:
                        continue
                    if pending:
                        block = pending + block
                    even = len(block) & ~1
                    pending = block[even:]
                    if not even:
                        continue
                    if not started:
                        started = True
                        yield rate
                    yield block[:even]
                active = False
                if not started or pending:
                    raise TtsError("speech.synthesis_failed")
                return
        finally:
            if active:
                await _cancel(client, endpoint, request_id)


def session_path(session_id: str) -> str:
    return "/v1/sessions/" + session_id


async def warmup(client: httpx.AsyncClient, endpoint: Endpoint, session_id: str):
    async with asyncio.timeout(SPEECH_SECONDS):
        response = await client.post(endpoint.base + "/v1/warmup", headers=endpoint.headers,
                                     json={"session_id": session_id}, timeout=SPEECH_SECONDS)
    data = json_object(response)
    if not response.is_success or not data.get("ready") or not data.get("resident"):
        raise TtsError("Voice provider did not become ready")
