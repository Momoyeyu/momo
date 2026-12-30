"""Only a consenting desktop visit may warm a scoped window during a local turn."""
from itertools import product
import json
import re
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.api.computer import DesktopPresence
from app.core.plugin_host import HostError
from app.services import app_permissions, computer, computer_tools
from app.services.run_context import current_run
from test_local_computer_attention import local, window, _window_call, _window_turn


@pytest.mark.parametrize("version, enabled, expected", [
    ("", True, "system"), ("14.1.9", True, "system"), ("14.2", False, "vision"),
    ("14.2.0", True, None), ("26.5", True, None), ("26.5.1", False, "vision"),
])
def test_live_hint_uses_only_the_os_version_and_existing_vision_proof(monkeypatch, version, enabled, expected):
    from app.api import computer as route
    from app.services import vision
    monkeypatch.setattr(route.platform, "mac_ver", lambda: (version, (), "arm64"))
    monkeypatch.setattr(vision, "enabled", lambda: enabled)
    assert route._follow_issue() == expected


@pytest.mark.parametrize("order", ["handoff-first", "update-first", "consent-first"])
@pytest.mark.parametrize("live_window,speed", list(product([True, False], ["fast","deliberate","balanced"])))
def test_preference_messages_can_never_grant_or_reopen_desktop_access(live, monkeypatch, order, live_window, speed):
    from app.core import runtime_link
    from app.api.asr import _desktop_visit
    from app.services import coordinator
    notices = []
    monkeypatch.setattr(runtime_link, 'publish', lambda topic, body: notices.append((topic, body)))
    monkeypatch.setattr(coordinator, "runtime", live.core)
    camera = live.camera

    def configure(command, grant):
        return camera.set_presence("owner", "lease", "pet", command, True, live_window, speed, grant)

    with pytest.raises(computer.ComputerError):
        configure(2, 1)
    assert camera.visit is None
    camera.set_presence("owner","lease","pet",3,True)
    original = _desktop_visit()
    if order == "update-first":
        ack = configure(4, 3)
        assert (ack["revision"], ack["visitRevision"]) == (4, 3)
        assert camera.visit.revision == 3 and _desktop_visit() == original
    if order == "consent-first":
        camera.revoke_pet_observation()
    else:
        camera.hand_back("lease", 3)
    with pytest.raises(computer.ComputerError):
        configure(5, 3)
    assert not camera.visit.observation and not camera.visit.live_window
    assert notices == [("desktop.watch", {"leaseId":"lease","revision":3,"active":enabled})
                       for enabled in (True, False)]
    camera.set_presence("owner", "lease", "pet", 6, True)
    assert _desktop_visit() != original
    with pytest.raises(computer.ComputerError):
        configure(8, 3)
    camera.hand_back("lease", 3)
    assert camera.visit.observation and not camera.visit.live_window and camera.visit.revision == 6
    assert configure(7, 6)["revision"] == 7


def test_preference_order_is_distinct_from_the_native_handoff_identity(live):
    camera = live.camera
    camera.set_presence("owner", "lease", "pet", 1, True)
    camera.set_presence("owner", "lease", "pet", 2, True, True, "fast", 1)
    live.start()
    live.window.read(view="overview")
    assert live.native.live_window
    ack = camera.set_presence("owner", "lease", "pet", 4, True, False, "deliberate", 1)
    assert not live.native.target and not live.native.live_window
    assert ack["revision"] == 4 and ack["visitRevision"] == 1 and camera.visit.revision == 1
    before = list(live.calls)
    camera.set_presence("owner", "lease", "pet", 3, True, True, "fast", 1)
    camera.set_presence("owner", "lease", "pet", 3, True)
    assert not camera.visit.live_window and camera.visit.action_speed == "deliberate"
    assert live.calls == before
    camera.hand_back("lease", 1)
    assert not camera.visit.observation


@pytest.mark.parametrize("data", [
    (False, "balanced", None), (True, "fast", None), (True, "fast", 2),
    (True, "fast", True), (True, "fast", 1.0),
])
def test_malformed_or_orphaned_settings_do_not_create_a_grant(live, data):
    with pytest.raises(computer.ComputerError):
        live.camera.set_presence("owner", "lease", "pet", 2, True, *data)
    assert not live.camera.visit


def test_explicit_defaults_are_still_a_preference_not_a_grant(live, monkeypatch):
    from fastapi.testclient import TestClient
    from app.api import app_permissions as access_api, computer as camera_api
    from app.main import app

    monkeypatch.setattr(camera_api, "computer", live.camera)
    monkeypatch.setattr(access_api, "native_desktop", lambda: True)
    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "fixture-only")
    client = TestClient(app)
    headers = {"origin": "momo://app", "x-momo-token": "fixture-only"}
    body = dict(clientId="owner", leaseId="lease", mode="pet", observation=True, revision=1)

    def post(**extra):
        return client.post("/api/computer/desktop/presence", json={**body, **extra}, headers=headers)

    assert post(liveWindow=False).status_code == 409
    assert post(actionSpeed="balanced").status_code == 409
    assert not live.camera.visit
    assert post().json()["revision"] == 1
    for invalid in (True, 1.5, 0, -1, "1", 2**53):
        assert post(visitRevision=invalid, revision=2, liveWindow=True).status_code == 422
    receipt = post(visitRevision=1, revision=2, liveWindow=True).json()
    assert receipt["liveWindow"] and receipt["visitRevision"] == 1 and receipt["revision"] == 2
    live.camera.hand_back("lease", 1)
    assert post(visitRevision=1, revision=3, liveWindow=True).status_code == 409
    assert not live.camera.visit.observation


def test_spoken_stop_is_not_invalidated_by_read_or_speed_preferences(live, monkeypatch):
    import asyncio
    from app.api.asr import _desktop_visit
    from app.services import coordinator
    from app.services.microphone_stream import TranscriptDelivery

    monkeypatch.setattr(coordinator, "runtime", live.core)
    live.camera.set_presence("owner", "lease", "pet", 1, True)
    sent = []

    async def send(event):
        sent.append(event)

    async def exercise():
        delivery = TranscriptDelivery(send, False, desktop_visit=_desktop_visit)
        await delivery.events([{"type":"speech_started"}])
        live.camera.set_presence("owner", "lease", "pet", 2, True, True, "fast", 1)
        await delivery.events([{"type":"transcript", "text":"停止操作"}])
        await delivery.close()

    asyncio.run(exercise())
    assert sent == [{"type":"speech_started"}, {"type":"transcript", "text":"停止操作", "sequence":1, "utterance":1}]


@pytest.fixture
def live(window, local, monkeypatch):
    core, native, camera = local[:3]
    native.stop()
    monkeypatch.setattr(app_permissions, 'native_desktop', lambda: True)
    monkeypatch.setattr(computer, 'native_desktop', lambda: True)
    trace = SimpleNamespace(host=core.host, permission=window.permissions, calls=[], protocol=1,
                            core=core, camera=camera, native=native, window=window)
    previous = core.host.request

    def request(method, params=None):
        trace.calls.append((method, params))
        if method == 'native.finishReads':
            return {'stopped': True}
        response = previous(method, params)
        if method == 'native.start':
            response.update(observationProtocol=1, liveWindowProtocol=trace.protocol)
        return response

    monkeypatch.setattr(core.host, 'request', request)
    def enter(enabled=True, revision=2, mode='pet', observing=True):
        if not enabled or mode != 'pet' or not observing:
            return camera.set_presence('owner', 'lease', mode, revision, observing)
        grant = camera.set_presence('owner', 'lease', mode, revision - 1, True)
        if grant['revision'] != revision - 1 or not grant['observation']:
            return grant
        return camera.set_presence('owner', 'lease', mode, revision, True, True, "balanced", revision - 1)
    trace.enter = enter
    trace.start = lambda: native.start(1, 12, ['observe', 'interact'], None, None)
    trace.reads = lambda: [params for method, params in trace.calls if method == 'native.observe']
    trace.ended = lambda: [params for method, params in trace.calls if method == 'native.finishReads']
    return trace


@pytest.mark.parametrize('enabled, protocol, mode', list(product([False, True], [0, 1, True, '1', 2], ['chat', 'pet'])))
def test_live_read_requires_a_specific_visit_and_protocol(live, enabled, protocol, mode):
    live.protocol = protocol
    live.enter(enabled, mode=mode)
    assert not live.calls
    live.start()
    start = next(p for m, p in live.calls if m == 'native.start')
    assert ('liveWindow' in start) is (enabled and mode == 'pet')
    assert not live.reads()
    active = enabled and type(protocol) is int and protocol == 1 and mode == 'pet'
    for view in ['overview', 'window', 'status']:
        receipt = live.window.read(view=view)
        call = live.reads()[-1]
        assert ('liveReadId' in call) is (active and view != 'status')
        assert 'liveWindow' not in call['command'] and 'liveUntil' not in call['command']
        assert 'liveReadId' not in receipt and 'liveWindow' not in receipt
        assert live.window.project() == {'overview':(512,384), 'window':(1024,768), 'status':None}[view]
    ids = [r['liveReadId'] for r in live.reads() if 'liveReadId' in r]
    assert not ids or (len(ids) == 2 and ids[0] == ids[1] and re.fullmatch(r'[0-9a-f]{32}', ids[0]))


def test_end_of_actual_pi_turn_ends_the_stream_but_preserves_the_binding(live, monkeypatch):
    live.enter()
    live.start()

    def script(results):
        if not results:
            return [_window_call('look', view='overview')]
        if 'after' not in results:
            return [_window_call('after', view='changes', version=results['look']['version'])]

    requests = _window_turn(monkeypatch, script)
    assert len(requests) == 3 and requests[1][1] and not requests[2][1]
    read_id = live.reads()[0]['liveReadId']
    assert live.reads()[1]['liveReadId'] == read_id
    assert read_id not in str(requests)
    assert live.ended() == [dict(bindingId='fixture', liveReadId=read_id)]
    assert live.native.target and not live.native.stop_unconfirmed


def test_late_end_cannot_kill_another_visit(live):
    live.enter()
    live.start()
    live.window.read(view='overview')
    read = live.reads()[-1]
    live.native.finish_live('earlier')
    assert not live.ended()
    live.native.finish_live(current_run.get())
    live.native.finish_live(current_run.get())
    assert live.ended() == [{'bindingId': 'fixture', 'liveReadId': read['liveReadId']}]
    live.native.stop()
    live.enter(False, 3)
    live.start()
    live.window.read(view='overview')
    assert 'liveReadId' not in live.reads()[-1]


def test_partial_or_untrusted_fields_cannot_opt_in(live):
    live.enter(False)
    live.start()
    for key in ['liveWindow', 'liveReadId', 'liveUntil']:
        assert live.window.read(view='overview', **{key: True})['code'] == 'INVALID_OBSERVATION'
        assert json.loads(computer_tools.execute('computer_request', {
            'permissions': ['observe'], 'windowId': 1, 'ownerPid': 12, key: True,
        }))['ok'] is False
    assert not live.reads()


def test_live_is_not_a_grant_or_a_continuous_desktop_capture(live):
    live.enter(True, observing=False)
    assert not live.camera.pet_visit().live_window
    assert live.window.read(view='overview')['code'] == 'OBSERVATION_PAUSED'
    assert not live.calls
    live.enter(True, 4)
    assert live.camera.pet_visit().live_window
    live.camera.revoke_pet_observation()
    assert not live.camera.pet_visit().live_window
    assert not live.calls


def test_a_stale_live_choice_cannot_resurrect_observation(live):
    live.enter(True)
    live.enter(False, 4, observing=False)
    live.enter(True, 3)
    visit = live.camera.pet_visit()
    assert visit.revision == 4 and not visit.observation and not visit.live_window


def test_failed_stream_end_retires_the_binding(live, monkeypatch):
    live.enter()
    live.start()
    live.window.read(view='overview')
    request = live.host.request

    def fail(method, params=None):
        if method == 'native.finishReads':
            raise TimeoutError('lost reply')
        return request(method, params)

    monkeypatch.setattr(live.host, 'request', fail)
    live.native.finish_live(current_run.get())
    assert not live.native.target and not live.native.stop_unconfirmed
    assert live.calls[-1][0] == 'native.stop'


def test_presence_requires_a_real_boolean_and_defaults_to_off():
    params = dict(clientId='owner', leaseId='lease', mode='pet', observation=True, revision=4)
    assert DesktopPresence(**params).liveWindow is False
    for bad in ['true', None, 0, 1, [], {}]:
        with pytest.raises(ValidationError):
            DesktopPresence(**params, liveWindow=bad)


@pytest.mark.parametrize('enabled,explicit,expected', [
    (True, {}, 'changes'), (False, {}, None), (True, {'after':'status'}, 'status'),
    (False, {'after':'changes'}, 'changes'),
])
def test_only_opted_in_turns_get_automatic_post_action_changes(live, monkeypatch, enabled, explicit, expected):
    live.enter(enabled)
    live.start()
    live.window.delta = {'x': 0, 'y': 0, 'width': 380, 'height': 256}
    args = dict(action='click', x=200, y=90, **explicit)
    reservation = computer_tools.capture_budget(_window_call('click', 'computer_action', version=1, **args))
    assert bool(reservation) is (expected == 'changes')

    def script(results):
        if not results:
            return [_window_call('initial', view='overview')]
        if 'apply' not in results:
            return [_window_call('apply', 'computer_action', version=results['initial']['version'], **args)]

    requests = _window_turn(monkeypatch, script)
    results, images = requests[-1]
    assert len(requests) == 3 and requests[1][1] == [(512,384)]
    assert sum(m == 'native.action' for m, _ in live.calls) == 1
    assert results['apply']['executed'] and not results['apply']['verified']
    assert results['apply'].get('view') == expected
    assert images == ([(380,256)] if expected == 'changes' else [])
    if expected is not None:
        assert results['initial']['superseded']
    if expected == 'changes':
        assert results['apply']['pixelsFollow'] and not results['apply'].get('superseded')


def test_a_new_owner_cannot_continue_the_former_live_stream(live, monkeypatch):
    live.enter()
    live.start()
    monkeypatch.setattr(live.core, 'active_meeting_id', lambda: 'someone-else')
    assert live.window.read(view='overview')['ok'] is False
    assert not live.reads()


@pytest.mark.parametrize('mode, observation, speed', list(product(
    ['pet', 'chat'], [True, False], ['deliberate', 'balanced', 'fast'])))
def test_action_speed_is_per_visit_and_cannot_be_provided_by_a_model(live, mode, observation, speed):
    receipt = live.camera.set_presence('owner', 'lease', mode, 1, observation)
    if mode == 'pet' and observation:
        receipt = live.camera.set_presence('owner', 'lease', mode, 2, observation, False, speed, 1)
    if mode == 'pet' and not observation:
        assert not live.camera.pet_visit().live_window
        assert live.camera.pet_visit().action_speed == 'balanced'
        assert 'actionSpeed' not in receipt
        return
    expected = speed if mode == 'pet' else 'balanced'
    assert receipt.get('actionSpeed', 'balanced') == expected
    assert not live.calls
    rejected = json.loads(computer_tools.execute('computer_request', {
        'windowId': 1, 'ownerPid': 12, 'permissions': ['observe', 'interact'], 'actionSpeed': speed,
    }))
    assert rejected['code'] == 'INVALID_OBSERVATION' and not live.calls
    live.start()
    start = next(p for m,p in live.calls if m == 'native.start')
    assert start.get('actionSpeed', 'balanced') == expected
    assert 'liveWindow' not in start
    live.camera.revoke_pet_observation()
    if mode == 'pet':
        assert live.camera.pet_visit().action_speed == 'balanced'


@pytest.mark.parametrize('value', ['normal', 1, True, '0', 'fastest', None])
def test_presence_rejects_unknown_action_speeds(value):
    with pytest.raises(ValidationError):
        DesktopPresence(clientId='owner', leaseId='lease', mode='pet', observation=True, revision=4,
                        actionSpeed=value)


@pytest.mark.parametrize('reason', ['REVOKED', 'TARGET_NOT_FOREGROUND', 'APP_IDENTITY_CHANGED',
                                    'TARGET_HIDDEN', 'SCREEN_PERMISSION_REQUIRED', 'USER_TAKEOVER'])
def test_live_capture_loses_authority_for_the_rest_of_the_turn(live, monkeypatch, reason):
    live.enter()
    live.start()
    host = live.host
    before = host.request
    attempted = []

    def deny(method, params=None):
        attempted.append(method)
        if method == 'native.observe':
            assert params.get('liveReadId')
            raise HostError(reason)
        return before(method, params)

    monkeypatch.setattr(host, 'request', deny)
    assert live.window.read(view='overview')['ok'] is False
    assert live.native.handed_back() and not live.native.handed_back('next')
    assert not live.native.target and not live.native.live_read
    assert live.window.read(view='overview')['ok'] is False
    for name, args in [('screen_observe', {}), ('computer_request', {
        'application':'Test', 'permissions':['observe'], 'view':'overview',
    })]:
        assert json.loads(computer_tools.execute(name, args))['ok'] is False
    assert attempted == ['native.observe', 'native.stop']


@pytest.mark.parametrize('reason', ['REVOKED', 'USER_TAKEOVER', 'FOCUS_CHANGED'])
def test_retired_window_failure_cannot_revoke_a_new_binding(live, monkeypatch, reason):
    live.enter()
    live.start()
    previous = live.native.generation
    original = live.host.request

    def replace(method, params=None):
        if method == 'native.observe':
            live.native.stop('replaced')
            live.start()
            raise HostError(reason)
        return original(method, params)

    monkeypatch.setattr(live.host, 'request', replace)
    assert live.window.read(view='overview')['ok'] is False
    assert live.native.generation > previous and live.native.target
    assert not live.native.handed_back()
