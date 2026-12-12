"""Only the trusted Pi process may request scoped callbacks for its own run."""
import json
import sys
import threading

import pytest

from app.contracts.errors import LlmError
from app.services import pi_transport


def test_private_process_is_reused_but_run_packets_are_isolated(monkeypatch, tmp_path):
    entry = tmp_path / "protocol.py"
    entry.write_text("""import json, os, sys
for line in sys.stdin:
    packet=json.loads(line)
    rid=packet['runId']
    if packet['type']=='start':
        print(json.dumps({'type':'event','runId':rid,'pid':os.getpid(),'secret':os.getenv('MOMO_DESKTOP_TOKEN')}),flush=True)
    if packet['type']=='result':
        print(json.dumps({'type':'done','runId':rid}),flush=True)
""")
    monkeypatch.setenv('MOMO_DESKTOP_TOKEN', 'never-inherit-this')
    monkeypatch.setenv('MOMO_NODE', sys.executable)
    monkeypatch.setenv('MOMO_HARNESS_ENTRY', str(entry))
    pi_transport.shutdown()
    try:
        pi_transport.prewarm()
        worker = pi_transport._connection
        assert worker._queues == {}
        pi_transport.prewarm()
        with pi_transport.session({}) as a, pi_transport.session({}) as b:
            frames = [next(r.packets(lambda: False)) for r in (b, a)]
            assert frames[0]['pid'] == frames[1]['pid'] == worker.process.pid
            assert [f['runId'] for f in frames] == [b.id, a.id]
            assert [f['secret'] for f in frames] == [None, None]
            for r in (a,b):
                r.send('result',id='reply',result={})
                assert [f['type'] for f in r.packets(lambda: False)] == ['done']
    finally:
        pi_transport.shutdown()
    assert worker.process.poll() is not None


def test_boot_only_prewarms_an_admitted_meeting(monkeypatch):
    from app.api import meeting
    from app.services.coordinator import CoordinationError
    from fastapi import HTTPException

    def enter(client, lease, *, restore):
        if client != 'allowed-client':
            raise CoordinationError('Rejected')
        return {'leaseId': 'boot'}

    attempts = []
    def no_worker():
        attempts.append(True)
        raise LlmError('unavailable')

    monkeypatch.setattr(meeting.runtime, 'enter', enter)
    monkeypatch.setattr(pi_transport, '_connect', no_worker)
    with pytest.raises(HTTPException):
        meeting.enter(meeting.LeaseIn(clientId='rejected-client'))
    assert not attempts
    assert meeting.enter(meeting.LeaseIn(clientId='allowed-client')) == {'leaseId': 'boot'}
    assert len(attempts) == 1


def test_crashed_transport_never_replays_a_run(monkeypatch,tmp_path):
    entry=tmp_path/'crash.py'
    attempts=tmp_path/'starts'
    entry.write_text(f"import sys\nsys.stdin.readline()\nopen({str(attempts)!r},'a').write('started\\n')\n")
    monkeypatch.setenv('MOMO_NODE',sys.executable)
    monkeypatch.setenv('MOMO_HARNESS_ENTRY',str(entry))
    pi_transport.shutdown()
    try:
        with pi_transport.session({}) as r, pytest.raises(LlmError, match='disconnected'):
            list(r.packets(lambda: False))
        assert attempts.read_text().splitlines() == ['started']
    finally:
        pi_transport.shutdown()
