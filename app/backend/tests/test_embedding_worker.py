"""A cold or wedged local tokenizer must not own the meeting's interpreter."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import subprocess
import sys
import time

import pytest

from app.core import embed

run_embedding = embed.embed  # conftest normally stubs inference for database tests.


@pytest.fixture
def process(monkeypatch, tmp_path):
    """Use real pipes and a separate interpreter without shipping model weights to CI."""
    (tmp_path / "manifest.json").touch()
    original = subprocess.Popen
    started = []
    monkeypatch.setattr(embed, 'resource_dir', lambda: tmp_path)
    monkeypatch.setattr(embed, '_worker', embed.EmbeddingWorker())

    def use_child(program):
        def start(command, **options):
            child = original([sys.executable, '-I', '-u', '-c', program], **options)
            started.append((child, command, options['env']))
            return child
        monkeypatch.setattr(subprocess, 'Popen', start)
        return started

    yield use_child
    embed.shutdown()
    monitor = embed._worker._monitor
    assert monitor is None or not monitor.is_alive()
    assert all(child.poll() is not None for child, *_ in started)


ECHO = """
import json, sys
for frame in sys.stdin.buffer:
    role, text = json.loads(frame)
    assert role in ('query', 'passage')
    index = (int(text.splitlines()[0]) + (role == 'passage')) % 384
    print(json.dumps([int(i == index) for i in range(384)]), flush=True)
"""


def test_no_launch_on_status_blank_text_or_oversize(process, tmp_path):
    calls = process(ECHO)
    assert embed.status()['state'] == 'missing'
    assert run_embedding('  ') is None
    assert run_embedding('a' * (1024 * 1024 + 1)) is None
    assert run_embedding('\ud800') is None
    (tmp_path / "manifest.json").unlink()
    assert run_embedding("1") is None
    assert not calls


def test_text_stays_in_pipe_and_parallel_requests_keep_their_roles(process, monkeypatch):
    for key in ('MOMO_DESKTOP_TOKEN', 'MOMO_DESKTOP_NONCE', 'MOMO_DATA_DIR', 'API_KEY', 'PYTHONPATH'):
        monkeypatch.setenv(key, 'sentinel-secret')
    calls = process(ECHO)
    def request(i):
        text = f'{i}\n周六の海 "private"'
        return run_embedding(text, {'role': 'passage' if i % 2 else 'query',
                                    'url': 'https://example.invalid', 'key': 'sentinel-secret'}).index(1)
    with ThreadPoolExecutor(max_workers=5) as pool:
        assert list(pool.map(request, range(12))) == [i + i % 2 for i in range(12)]
    assert len(calls) == 1
    child, argv, env = calls[0]
    assert child.poll() is None
    for value in ('sentinel-secret', 'private"', '周六', 'example.invalid'):
        assert value not in repr((argv, env))
    embed.shutdown()
    assert child.poll() is not None
    assert run_embedding('3') is None
    assert len(calls) == 1


@pytest.mark.parametrize('reply', ['[0.1]', '[true,' + '0,' * 382 + '0]',
                                   '[NaN,' + '0,' * 382 + '0]', 'z' * 34000, 'private-sentinel'])
def test_unusable_result_discards_process_without_logging_content(process, reply):
    calls = process(f"input(); print({reply!r}, flush=True)")
    assert run_embedding('private-sentinel') is None
    assert calls[0][0].poll() is not None
    assert 'private-sentinel' not in str(embed.status())


def test_proc_crash_and_timeout_release_requests_and_retry_on_demand(process, monkeypatch):
    monkeypatch.setattr(embed, '_RETRY_DELAY', 0)
    monkeypatch.setattr(embed, '_COLD_TIMEOUT', 0.6)
    calls = process('import os; input(); os._exit(1)')
    assert run_embedding('1') is None
    process('import time; input(); time.sleep(30)')
    start = time.monotonic()
    assert run_embedding('2') is None
    assert time.monotonic() - start < 4
    assert all(p.poll() is not None for p, *_ in calls)
    monkeypatch.setattr(embed, '_COLD_TIMEOUT', 10)
    process(ECHO)
    assert run_embedding('3').index(1) == 3
    assert len(calls) == 3


def test_shutdown_interrupts_inference_before_waiting_for_index_thread(process, tmp_path):
    ready = tmp_path / 'ready'
    calls = process(f"""
from pathlib import Path
import time
input()
Path({str(ready)!r}).touch()
time.sleep(30)
""")
    with ThreadPoolExecutor(max_workers=2) as pool:
        active = pool.submit(run_embedding, '1')
        waiting = pool.submit(run_embedding, '2')
        deadline = time.monotonic() + 6
        while not ready.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        start = time.monotonic()
        embed.shutdown()
        assert ready.is_file()
        assert active.result(timeout=2) is None and waiting.result(timeout=2) is None
        assert time.monotonic() - start < 2
    assert len(calls) == 1


def test_failed_model_is_not_spawned_again_for_every_queued_request(process):
    calls = process("input(); print('invalid', flush=True)")
    for _ in range(3):
        assert run_embedding("4") is None
    assert len(calls) == 1
    embed.shutdown()
    embed.start()
    process(ECHO)
    assert run_embedding("1").index(1) == 1
    assert len(calls) == 2


def test_status_can_be_read_and_shutdown_does_not_wait_for_a_full_pipe(process, tmp_path):
    ready = tmp_path / 'child-up'
    calls = process(f"""
from pathlib import Path
import time
Path({str(ready)!r}).touch()
time.sleep(30)
""")
    with ThreadPoolExecutor(max_workers=2) as pool:
        active = pool.submit(run_embedding, "x" * 900000)
        deadline = time.monotonic() + 6
        while not ready.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        try:
            assert ready.is_file()
            assert pool.submit(embed.status).result(timeout=1)["dimension"] == 384
            assert not active.done()
        finally:
            start = time.monotonic()
            embed.shutdown()
        assert time.monotonic() - start < 2
        assert active.result(timeout=2) is None
    assert len(calls) == 1


def test_disappearing_child_is_replaced_on_next_request(process):
    calls = process(ECHO)
    assert run_embedding('3').index(1) == 3
    child = calls[0][0]
    child.kill()
    child.wait(timeout=5)
    assert not embed._worker.state(embed.resource_dir())[0]
    assert run_embedding('6').index(1) == 6
    assert len(calls) == 2


def test_model_entry_rejects_non_inference_frames(tmp_path):
    from os import environ
    command = [sys.executable, '-Esu', str(Path(__file__).resolve().parents[1] / 'desktop.py'), '--embed-stdio']
    result = subprocess.run(command, env={'MOMO_E5_DIR': str(tmp_path), **{
        k: environ[k] for k in ('SYSTEMROOT', 'PATH') if k in environ}},
        input=b'["other","data"]\n', capture_output=True, timeout=10)
    assert result.returncode != 0
    assert not result.stdout and not result.stderr


@pytest.mark.parametrize('blocked_role', ['query', 'passage'])
def test_slow_encoder_keeps_running_while_search_returns_visible_lexical_matches(
    process, monkeypatch, blocked_role,
):
    from threading import Event
    from app.services import memory

    monkeypatch.setattr(embed, 'embed', run_embedding)
    monkeypatch.setattr(embed, '_QUERY_WAIT', 0.08)
    started, release = Event(), Event()
    requests = []

    def delayed(child, payload):
        import json
        role, text = json.loads(payload)
        requests.append((role, text))
        if len(requests) == 1:
            started.set()
            assert release.wait(timeout=8)
        index = 1 if len(requests) == 1 else 2
        return [float(i == index) for i in range(embed.DIMENSION)]

    monkeypatch.setattr(embed, '_exchange', delayed)
    calls = process(ECHO)
    own = memory.add_memory('周六去看海。', pinned=True)
    with memory.audience_scope('qq:other'):
        memory.add_memory('周六去看海。')
    with ThreadPoolExecutor(max_workers=2) as pool:
        try:
            if blocked_role == 'query':
                first = pool.submit(memory.search_memories, '周六')
            else:
                first = pool.submit(run_embedding, '周六去看海。', {'role': 'passage'})
            assert started.wait(timeout=4)
            if blocked_role == 'query':
                assert [r['id'] for r in first.result(timeout=2)] == [own['id']]
            second = pool.submit(memory.search_memories, '看海')
            assert [r['id'] for r in second.result(timeout=2)] == [own['id']]
            assert len(requests) == 1 and requests[0][0] == blocked_role
            assert not embed.status()['error']
            assert calls[0][0].poll() is None
        finally:
            release.set()
        if blocked_role == 'passage':
            assert first.result(timeout=2).index(1) == 1
        assert run_embedding('next').index(1) == 2
    assert len(calls) == 1 and len(requests) == 2


def test_warm_deadline_replaces_a_cold_deadline_and_does_not_kill_a_replacement(process, monkeypatch):
    monkeypatch.setattr(embed, "_WARM_TIMEOUT", 0.1)
    monkeypatch.setattr(embed, "_RETRY_DELAY", 0)
    calls = process(ECHO.replace("    role, text", "    if b'stall' in frame: __import__('time').sleep(10)\n    role, text"))
    assert run_embedding("1").index(1) == 1
    guard = embed._worker._monitor
    started = time.monotonic()
    assert run_embedding("stall") is None
    assert time.monotonic() - started < 4
    assert calls[0][0].poll() is not None
    monkeypatch.setattr(embed, "_WARM_TIMEOUT", 5)
    assert run_embedding("2").index(1) == 2
    assert run_embedding("3").index(1) == 3
    assert len(calls) == 2 and calls[1][0].poll() is None
    assert embed._worker._monitor is guard


def test_frozen_inference_child_keeps_runtime_paths_and_omits_desktop_secrets(monkeypatch, tmp_path):
    model = tmp_path / '模型 日本語'
    model.mkdir()
    monkeypatch.setattr(embed.sys, 'frozen', True, raising=False)
    monkeypatch.setenv('SystemRoot', r'C:\Windows')
    monkeypatch.setenv('_PYI_APPLICATION_HOME_DIR', str(tmp_path))
    monkeypatch.setenv('MOMO_DESKTOP_TOKEN', 'secret')
    monkeypatch.setenv('MOMO_DATA_DIR', 'private')
    monkeypatch.setattr(subprocess, 'CREATE_NO_WINDOW', 0x08000000, raising=False)
    monkeypatch.setattr(subprocess, 'Popen', lambda command, **options: (command, options))

    command, options = embed._launch(model)
    assert command == [sys.executable, '--embed-stdio']
    assert options['creationflags'] == 0x08000000 and options['close_fds']
    env = {k.upper(): v for k, v in options['env'].items()}
    assert env['SYSTEMROOT'] == r'C:\Windows'
    assert env['_PYI_APPLICATION_HOME_DIR'] == str(tmp_path)
    assert env['MOMO_E5_DIR'] == str(model.resolve())
    assert 'MOMO_DESKTOP_TOKEN' not in env and 'MOMO_DATA_DIR' not in env
