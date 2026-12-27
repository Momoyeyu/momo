"""Staged frames share one wakeup but never share a deadline or a grant."""
from types import SimpleNamespace

import pytest

from app.services import observation


@pytest.fixture
def clock(monkeypatch):
    state = SimpleNamespace(now=0, pending={}, wakeups=[])

    def schedule(delay, callback):
        def start():
            state.wakeups.append((state.now + delay, callback))
        return SimpleNamespace(start=start)

    # A real wakeup left by another test cannot see the fake clock.
    with observation._lock, monkeypatch.context() as patch:
        patch.setattr(observation, '_pending', state.pending)
        patch.setattr(observation, '_expiry_timer', None)
        patch.setattr(observation, 'threading', SimpleNamespace(Timer=schedule))
        patch.setattr(observation, 'time', SimpleNamespace(monotonic=lambda: state.now))
        patch.setattr(observation.vision, 'normalize', lambda raw, **_: (raw, 3, 2, False))
        yield state


def stage(run, contents=b'frame'):
    observation.stage(run, contents, lambda: None)


def test_consumed_frames_do_not_leave_a_thread_per_request(clock):
    for index in range(250):
        clock.now = index / 30
        stage('player')
        observation.discard('player')
    assert len(clock.wakeups) == 1
    clock.now, expire = clock.wakeups.pop()
    expire()
    assert clock.wakeups == [] and not clock.pending


def test_delayed_wakeup_skips_consumed_and_replaced_frames_and_uses_each_deadline(clock):
    stage('replaced', b'old')
    clock.now = 2
    stage('consumed')
    stage('expires')
    observation.discard('consumed')
    clock.now = 5
    stage('replaced', b'new')
    clock.now = 6
    stage('other')
    assert len(clock.wakeups) == 1
    deadline, expire = clock.wakeups.pop()
    assert deadline == 15
    clock.now = 18
    expire()
    assert set(clock.pending) == {'replaced', 'other'}
    assert clock.pending['replaced'][1] == b'new'
    for deadline, remaining in ((20, {'other'}), (21, set())):
        clock.now, expire = clock.wakeups.pop()
        assert clock.now == deadline
        expire()
        assert set(clock.pending) == remaining
    assert not clock.wakeups
    stage('new')
    assert len(clock.wakeups) == 1


def test_capacity_can_be_reused_at_expiry_even_before_the_callback_runs(clock):
    for run in range(8):
        stage(run)
    with pytest.raises(ValueError, match='capacity'):
        stage('overflow')
    clock.now = 14
    stage(1, b'replacement')
    clock.now = 15
    stage('new')
    assert set(clock.pending) == {1, 'new'}
    assert len(clock.wakeups) == 1
    clock.wakeups.pop()[1]()
    assert clock.wakeups[0][0] == 29


def test_scheduler_failure_does_not_strand_private_frames(clock, monkeypatch):
    stage('old')
    clock.now = 5
    stage('live')
    clock.now, expire = clock.wakeups.pop()

    def exhausted():
        raise RuntimeError('out of threads')

    monkeypatch.setattr(observation.threading, 'Timer', lambda *_: SimpleNamespace(start=exhausted))
    with pytest.raises(RuntimeError, match='out of threads'):
        expire()
    assert not clock.pending and observation._expiry_timer is None


def test_exact_deadline_is_already_expired_before_a_delayed_wakeup(clock, monkeypatch):
    from app.services import computer_tools, vision
    from app.services.run_context import current_run

    token = current_run.set('current')
    try:
        monkeypatch.setattr(computer_tools, '_pending', clock.pending)
        monkeypatch.setattr(computer_tools, 'time', observation.time)
        monkeypatch.setattr(computer_tools, 'require_local', lambda: 'current')
        stage('current')
        clock.now = 15
        with pytest.raises(vision.VisionError, match='observationExpired'):
            computer_tools.fit_observation([], {})
        with pytest.raises(vision.VisionError, match='observationExpired'):
            computer_tools.project([], {}, require_observation=True)
        assert not clock.pending
    finally:
        current_run.reset(token)
