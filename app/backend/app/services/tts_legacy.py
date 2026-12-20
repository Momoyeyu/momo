"""Pre-v1 providers. No transport or model options leak into game requests."""
from __future__ import annotations

import asyncio
import base64
import io
import struct
import wave
from collections.abc import AsyncIterator
from pathlib import Path

import httpx

from .tts_protocol import Endpoint, TtsError, json_object, sample_rate

_MAX_WAV_HEADER = 64 * 1024
_MAX_INDEX_WAV_BYTES = 32 * 1024 * 1024


async def _index(client: httpx.AsyncClient, endpoint: Endpoint, text: str, language: str, ref: Path):
    payload = {
        "input": text, "language": language,
        "reference_audio": base64.b64encode(await asyncio.to_thread(ref.read_bytes)).decode("ascii"),
        "reference_name": ref.name,
    }
    wav = bytearray()
    async with client.stream("POST", endpoint.base + "/v1/audio/speech",
                             json=payload, headers=endpoint.headers) as response:
        if response.status_code != 200:
            raise TtsError(f"IndexTTS upstream HTTP {response.status_code}")
        async for chunk in response.aiter_bytes():
            if len(wav) + len(chunk) > _MAX_INDEX_WAV_BYTES:
                raise TtsError("IndexTTS response too large")
            wav.extend(chunk)
    try:
        with wave.open(io.BytesIO(wav), "rb") as audio:
            if audio.getnchannels() != 1 or audio.getsampwidth() != 2 or not audio.getnframes():
                raise TtsError("Expected mono PCM16 speech WAV")
            frame_count = audio.getnframes()
            rate, pcm = sample_rate(audio.getframerate()), audio.readframes(frame_count)
        if len(pcm) != frame_count * 2:
            raise TtsError("Truncated speech WAV data")
    except (wave.Error, EOFError) as error:
        raise TtsError("Invalid IndexTTS WAV") from error
    yield rate
    for offset in range(0, len(pcm), 16_384):
        yield pcm[offset:offset + 16_384]


async def _wav_header(source: AsyncIterator[bytes]) -> tuple[int, int | None, bytes]:
    """Find the first PCM frame without waiting for the whole utterance."""
    buf = bytearray()

    async def require(end: int):
        if end > _MAX_WAV_HEADER + 2:
            raise TtsError("Speech WAV header too large")
        while len(buf) < end:
            part = await anext(source, None)
            if part is None:
                raise TtsError("Incomplete speech WAV header or missing audio")
            buf.extend(part)

    await require(12)
    if buf[:4] != b"RIFF" or buf[8:12] != b"WAVE":
        raise TtsError("Expected speech WAV")
    offset = 12
    rate = None
    while True:
        await require(offset + 8)
        tag, size = struct.unpack_from("<4sI", buf, offset)
        offset += 8
        if tag == b"data":
            # GPT-SoVITS emits a zero-length data header before streaming raw
            # PCM. Pipe encoders can use UINT32_MAX for the same purpose.
            length = None if size in (0, 0xFFFFFFFF) else size
            if rate is None or (length is not None and length % 2):
                raise TtsError("Invalid speech WAV data")
            await require(offset + 2)
            return rate, length, bytes(buf[offset:])

        end = offset + size + size % 2  # RIFF chunks are word-aligned.
        await require(end)
        if tag == b"fmt ":
            if size < 16 or rate is not None:
                raise TtsError("Invalid speech WAV format")
            codec, channels, hz, _, align, bits = struct.unpack_from("<HHIIHH", buf, offset)
            if codec == 0xFFFE and size >= 40:  # WAVE_FORMAT_EXTENSIBLE
                extra, valid_bits, subtype = struct.unpack_from("<HH4x16s", buf, offset + 16)
                if 22 <= extra <= size - 18 and valid_bits == 16 and subtype == bytes.fromhex(
                    "0100000000001000800000aa00389b71"
                ):
                    codec = 1
            if (codec, channels, align, bits) != (1, 1, 2, 16):
                raise TtsError("Expected mono PCM16 speech WAV")
            rate = sample_rate(hz)
        offset = end


async def _gpt(client: httpx.AsyncClient, endpoint: Endpoint, text: str, language: str, ref: Path, prompt: str):
    payload = {
        "text": text, "text_lang": language,
        "ref_audio": base64.b64encode(await asyncio.to_thread(ref.read_bytes)).decode("ascii"),
        "ref_audio_name": ref.name, "prompt_text": prompt, "prompt_lang": language,
        "media_type": "wav", "streaming_mode": True,
        "text_split_method": "cut5", "parallel_infer": True,
    }
    url = endpoint.base if endpoint.base.endswith("/tts") else endpoint.base + "/tts"
    async with client.stream("POST", url, headers=endpoint.headers, json=payload) as response:
        if response.status_code != 200:
            raise TtsError(f"GPT-SoVITS upstream HTTP {response.status_code}")
        source = response.aiter_bytes()
        rate, size, block = await _wav_header(source)
        yield rate
        sent = 0
        while block is not None:
            # A finite data chunk may be followed by non-audio metadata.
            pcm = block if size is None else block[:size - sent]
            if pcm:
                yield pcm
                sent += len(pcm)
            if sent == size:
                return
            block = await anext(source, None)
        if size is not None or sent % 2:
            raise TtsError("Truncated speech WAV data")


def stream(client: httpx.AsyncClient, endpoint: Endpoint, text: str, language: str, ref: Path, prompt: str):
    if endpoint.engine == "index-tts":
        return _index(client, endpoint, text, language, ref)
    return _gpt(client, endpoint, text, language, ref, prompt)


def session_path(session_id: str) -> str:
    return "/session/" + session_id


async def readiness(client: httpx.AsyncClient, endpoint: Endpoint) -> tuple[bool, str]:
    response = await client.get(endpoint.base + "/readyz", headers=endpoint.headers)
    if response.status_code in (404, 405) and endpoint.engine == "gpt-sovits":
        # Some external api_v2 installations only expose their docs.
        docs = await client.get(endpoint.base + "/docs", headers=endpoint.headers)
        return docs.is_success, f"HTTP {docs.status_code}"
    ready = response.status_code == 200 and json_object(response).get("ready") is True
    return ready, "ready" if ready else f"Not ready (HTTP {response.status_code})"
