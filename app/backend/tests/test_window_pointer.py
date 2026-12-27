"""Synthetic gestures must be constrained to a single projected image."""
import itertools
import math

import pytest

from app.services import computer_tools, window_input
from app.core.plugin_host import HostError
from test_live_window import live
from test_local_computer_attention import local, window, _window_call, _window_turn


ACTIONS = ('double_click', 'right_click', 'hover', 'drag')


def _act(action, x=30, y=15):
    return {'action': action, 'x': x, 'y': y, **({'toX': 120, 'toY': 70} if action == 'drag' else {})}


def _properties():
    for tool in computer_tools.declarations():
        if tool['function']['name'] == 'computer_action':
            return tool['function']['parameters']['properties']
    return {}


def test_pointer_protocol_is_opt_in_typed_and_not_a_game_or_text_fallback(window, local, monkeypatch):
    runtime, native, *_ = local
    original = runtime.host.request
    protocol = None

    def request(method, params=None):
        result = original(method, params)
        if method == 'native.start':
            return {**result, 'observationProtocol': 1, 'controlProtocol': 1, 'pointerProtocol': protocol}
        return result

    monkeypatch.setattr(runtime.host, 'request', request)
    for protocol, interact in itertools.product((0, 1, 2, True, '1', None), (False, True)):
        native.stop()
        native.start(1, 12, ['observe', 'interact'] if interact else ['observe'], None, None)
        enabled = interact and type(protocol) is int and protocol == 1
        assert native.can_pointer is enabled
        props = _properties()
        names = set(props.get('action', {}).get('enum', []))
        assert (names & set(ACTIONS)) == (set(ACTIONS) if enabled else set())
        assert ('toX' in props and 'toY' in props) is enabled
        assert 'actionSpeed' not in props and 'duration' not in props
        native.text_only = True
        assert not set(ACTIONS).intersection(_properties().get('action', {}).get('enum', []))
        native.text_only = False
        assert computer_tools.declarations(source='qq') == []
    native.stop()
    assert not native.can_pointer


@pytest.mark.parametrize('action', ACTIONS)
def test_pi_coordinates_are_relative_to_the_latest_retina_detail(window, action, monkeypatch):
    window.native.can_pointer = True

    def script(results):
        if 'overview' not in results:
            return [_window_call('overview', view='overview')]
        if 'detail' not in results:
            return [_window_call('detail', view='region', version=results['overview']['version'],
                                 x=20, y=10, width=80, height=40)]
        if 'act' not in results:
            return [_window_call('act','computer_action', version=results['detail']['version'],
                                 **_act(action), after='status')]

    requests = _window_turn(monkeypatch, script)
    assert requests[1][1] == [(512, 384)] and requests[2][1] == [(320, 160)]
    receipt = requests[-1][0]['act']
    assert receipt['executed'] is True and receipt['verified'] is False
    assert receipt['view'] == 'status' and not receipt['pixelsFollow']
    issued = {'action': action, 'x': 55, 'y': 27.5}
    if action == 'drag':
        issued.update(toX=100, toY=55)
    assert window.calls[2:] == [issued, {'action':'observe','view':'status'}]
    assert window.native.last_input.summary()['action'] == action


@pytest.mark.parametrize('action', ACTIONS)
def test_live_window_readback_follows_pointer_actions(live, action):
    live.enter()
    live.start()
    live.native.can_pointer = True
    version = live.window.read(view='overview')['version']
    live.window.project()
    receipt = live.window.act(version, **_act(action))
    assert receipt['executed'] is True and receipt['verified'] is False
    assert receipt['view'] == 'changes' and receipt['pixelsFollow'] is False
    assert live.reads()[-1]['command'] == {'action':'observe','view':'changes','base':version}


@pytest.mark.parametrize('action', ACTIONS)
def test_neither_invented_versions_nor_mixed_effects_can_dispatch(window, action):
    version = window.read(view='overview')['version']
    window.native.can_pointer = True

    def act(**changes):
        return window.act(version, **{**_act(action), **changes})

    assert act()['code'] == 'STALE_OBSERVATION'
    window.project()
    window.native.can_pointer = False
    assert act()['code'] == 'INVALID_OBSERVATION'
    window.native.can_pointer = True
    for key in ['actionSpeed','durationMs','path','text','windowId','button','checked','shape','delta',
                'controlToken','inputLease','pointerProof','key','modifiers']:
        assert act(**{key: 'untrusted'})['code'] == 'INVALID_OBSERVATION'
    for axis in ['x','y'] + (['toX','toY'] if action == 'drag' else []):
        bound = 512 if axis in ('x','toX') else 384
        for value in [None, '6', True, -1, math.nan, math.inf, bound, 1536]:
            assert act(**{axis:value})['code'] == 'INVALID_COORDINATE'
    if action != 'drag':
        assert act(toX=30, toY=80)['code'] == 'INVALID_OBSERVATION'
    else:
        assert act(toX=30,toY=15)['code'] == 'INVALID_COORDINATE'
        assert act(toX=32.99,toY=15)['code'] == 'INVALID_COORDINATE'
        assert act(toX=250,toY=175)['code'] == 'INVALID_COORDINATE'
    assert len(window.calls) == 1
    assert act()['executed'] is True
    assert act()['code'] == 'STALE_OBSERVATION'
    assert len(window.calls) == 2


@pytest.mark.parametrize('action, code', list(itertools.product(ACTIONS, (
    'POINTER_INTERRUPTED', 'FOCUS_CHANGED', 'USER_TAKEOVER', 'NATIVE_TIMEOUT', 'NATIVE_HELPER_FAILED',
))))
def test_partial_dispatch_never_allows_a_replay_or_second_action(action, code):
    guard = window_input.TurnGuard()
    guard.record('computer_action', _act(action), {'ok':False, 'code':code})
    assert guard.finish and not guard.allows('computer_action')
    assert not guard.allows('computer_request') and not guard.allows('browser_action')


@pytest.mark.parametrize('action', ['double_click','drag'])
def test_pi_interrupt_never_dispatches_a_second_effect(window, action, local, monkeypatch):
    runtime = local[0]
    original = runtime.host.request
    window.native.can_pointer = True
    attempts = []

    def interrupted(method, params=None):
        if method == 'native.action':
            attempts.append(params['command'])
            raise HostError('POINTER_INTERRUPTED')
        return original(method, params)

    monkeypatch.setattr(runtime.host, 'request', interrupted)

    def script(results):
        if 'image' not in results:
            return [_window_call('image', view='overview')]
        if 'gesture' not in results:
            version = results['image']['version']
            return [_window_call('gesture', 'computer_action', version=version, **_act(action)),
                    _window_call('retry', 'computer_observe', view='overview')]

    results = _window_turn(monkeypatch, script)[-1][0]
    assert results['gesture']['ok'] is False and results['gesture']['code'] == 'POINTER_INTERRUPTED'
    assert results['retry']['code'] == 'TOOL_UNAVAILABLE'
    assert len(attempts) == 1 and attempts[0]['action'] == action
