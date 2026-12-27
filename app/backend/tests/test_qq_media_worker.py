"""Exercise the QQ codec boundary without a client, network, display or audio device."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

import pytest

from app.core import child_process, qq_media
from app.services import qq_audio, qq_video

BACKEND = Path(__file__).resolve().parents[1]
CLIP = (BACKEND / "tests/fixtures/qq-color-pattern.mp4").read_bytes()


def test_video_and_voice_never_import_pyav_in_the_attention_owner(tmp_path):
    # A cold extension load may keep the interpreter lock for longer than
    # the native watchdog. Exercise the actual source entry in a clean process.
    script = """
import io, sys, wave
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from app.services import qq_audio, qq_video
clip = Path(sys.argv[2]).read_bytes()
assert qq_video.inspect_mp4(clip, native_cover=True)["thumbnail"].startswith(b"\\x89PNG")
assert qq_video.sample_mp4(clip)["sampleSeconds"] == [0, .25]
assert qq_video.mp4_type(clip) == "video/mp4"
assert qq_audio.video_speech(clip) == b""
raw = io.BytesIO()
with wave.open(raw, "wb") as wav:
    wav.setparams((2, 2, 8000, 0, "NONE", ""))
    wav.writeframes(bytes(8000*4))
assert len(qq_audio.pcm_bytes(raw.getvalue(), "audio/wav")) == 32000
assert "av" not in sys.modules and "av._core" not in sys.modules
"""
    env = {k:v for k,v in os.environ.items() if not k.startswith("MOMO_")}
    env["MOMO_DATA_DIR"] = str(tmp_path / "unused")
    subprocess.run([sys.executable, "-IB", "-c", script, str(BACKEND),
                    str(BACKEND / "tests/fixtures/qq-color-pattern.mp4")],
                   check=True, env=env, timeout=60)
    assert not (tmp_path / "unused").exists()


@pytest.fixture
def decoder(monkeypatch):
    worker = qq_media.Decoder()
    monkeypatch.setattr(qq_media, "_decoder", worker)
    yield worker
    worker.close()


def test_no_process_for_idle_or_pcm_and_one_reusable_process_for_mixed_calls(decoder):
    qq_media.start()
    pcm = b"\x00\x01" * 320
    assert qq_audio.pcm_bytes(qq_audio.wav_bytes(pcm), "audio/wav") == pcm
    assert not qq_video.mp4_type(b"not a video")
    assert decoder._child is None

    first = qq_video.inspect_mp4(CLIP)
    child = decoder._child
    assert child is not None and first["thumbnail"].startswith(b"\xff\xd8")
    with ThreadPoolExecutor(max_workers=3) as callers:
        image = callers.submit(qq_video.sample_mp4, CLIP)
        track = callers.submit(qq_audio.video_speech, CLIP)
        mime = callers.submit(qq_video.mp4_type, CLIP)
        assert image.result()["sampleSeconds"] == [0, 0.25]
        assert track.result() == b""
        assert mime.result() == "video/mp4"
    assert decoder._child is child
    if os.name != "nt":
        assert os.getpgid(child.pid) == os.getpgrp()
    qq_media.shutdown()
    assert child.poll() is not None
    with pytest.raises(ValueError):
        decoder.read("cover", CLIP)
    qq_media.start()
    assert qq_media._decoder is not decoder and qq_media._decoder._child is None


def test_frozen_media_child_uses_the_existing_executable_and_only_platform_environment(monkeypatch):
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setenv("_PYI_APPLICATION_HOME_DIR", "test-app")
    monkeypatch.setenv("SystemRoot", "test-os")
    for key in ("MOMO_DESKTOP_TOKEN", "MOMO_DATA_DIR", "MOMO_DESKTOP_NONCE", "MOMO_E5_DIR",
                "MOMO_QQ_RUNTIME_CONFIG", "PYTHONPATH", "API_KEY"):
        monkeypatch.setenv(key, "private-test-sentinel")
    monkeypatch.setattr(subprocess, "CREATE_NO_WINDOW", 0x08000000, raising=False)
    monkeypatch.setattr(subprocess, "Popen", lambda command, **kwargs: (command, kwargs))
    command, options = child_process.launch("--qq-media-stdio")
    assert command == [sys.executable, "--qq-media-stdio"]
    assert options["close_fds"] and options["creationflags"] == 0x08000000
    assert options["stdin"] == options["stdout"] == subprocess.PIPE
    assert not options.get("start_new_session") and options.get("process_group", -1) == -1
    env = {k.upper(): v for k, v in options["env"].items()}
    assert env["SYSTEMROOT"] == "test-os" and env["_PYI_APPLICATION_HOME_DIR"] == "test-app"
    assert "private-test-sentinel" not in repr(options)


def _stall(monkeypatch):
    started = threading.Event()
    children = []

    def launch(mode):
        assert mode == "--qq-media-stdio"
        child = subprocess.Popen([sys.executable, "-Iu", "-c", "import time;time.sleep(60)"],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        children.append(child)
        started.set()
        return child

    monkeypatch.setattr(qq_media, "launch", launch)
    return started, children


def test_profile_close_interrupts_a_blocked_write_and_reaps_the_decoder(monkeypatch, decoder):
    started, children = _stall(monkeypatch)
    with ThreadPoolExecutor(max_workers=2) as pool:
        pending = pool.submit(decoder.read, "cover", bytes(qq_media.MAX_BYTES))
        assert started.wait(3)
        pool.submit(qq_media.shutdown).result(timeout=2)
        with pytest.raises(ValueError):
            pending.result(timeout=2)
    assert len(children) == 1 and children[0].poll() is not None
    assert children[0].stdin.closed and children[0].stdout.closed


def test_timeout_cannot_replay_or_kill_a_later_request(monkeypatch, decoder):
    with monkeypatch.context() as patch:
        _, children = _stall(patch)
        patch.setattr(qq_media, "_DECODE_TIMEOUT", .12)
        with pytest.raises(ValueError):
            decoder.read("cover", CLIP)
    assert len(children) == 1 and children[0].poll() is not None
    assert decoder._child is None
    assert qq_video.inspect_mp4(CLIP)["width"] == 32


@pytest.mark.parametrize("response", [
    b"", b"bogus\n", b'{"size":true}\n', b'{"size":5}\nxx', b'{"size":4194304}\n',
    b'{"size":0}\n', b'{"width":32,"height":32,"duration":NaN,"size":8}\n\x89PNG\r\n\x1a\n',
])
def test_broken_replies_retire_only_the_failed_child(monkeypatch, decoder, response):
    children = []

    def launch(mode):
        program = f"import sys; sys.stdin.buffer.readline(); sys.stdout.buffer.write({response!r})"
        child = subprocess.Popen([sys.executable, "-Iu", "-c", program], stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        children.append(child)
        return child

    monkeypatch.setattr(qq_media, "launch", launch)
    with pytest.raises(ValueError, match="unavailable"):
        decoder.read("cover", b"private-attachment")
    assert len(children) == 1 and children[0].poll() is not None
    assert decoder._child is None


def test_codec_entry_never_opens_a_filename_or_desktop_session(tmp_path):
    command = [sys.executable, "-Esu", str(BACKEND / "desktop.py"), "--qq-media-stdio"]
    header = json.dumps({"op":"cover","path":"private-attachment","size":len(CLIP)}).encode()
    profile = tmp_path / "unused"
    result = subprocess.run(command, input=header+b"\n"+CLIP, capture_output=True, timeout=45,
                            env={**os.environ,"MOMO_DATA_DIR":str(profile)},
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    assert result.returncode == 2 and not result.stdout and not profile.exists()
    assert b"private-attachment" not in result.stderr
