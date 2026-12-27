"""Selection and first evidence share a model round, never an input grant."""
from itertools import product
import json

import pytest

from app.services import computer_tools
from test_local_computer_attention import local, window, _window_call, _window_turn


@pytest.fixture
def unbound(window, local, monkeypatch):
    window.native.stop()
    window.calls.clear()
    host = local[0].host
    original = host.request

    def request(method, params=None):
        answer = original(method, params)
        if method == 'native.start':
            answer['observationProtocol'] = 1
        if method == 'native.observe':
            answer.update(private='SECRET', path='SECRET', bindingId='SECRET')
        return answer

    monkeypatch.setattr(host, 'request', request)
    return window


SELECTORS = [{'application': 'Test'}, {'windowId': 1, 'ownerPid': 12}]
PERMISSIONS = [['observe'], ['interact', 'observe']]
VIEWS = ['status', 'overview']


@pytest.mark.parametrize('selector, permissions, view', list(product(SELECTORS, PERMISSIONS, VIEWS)))
def test_selection_returns_the_first_view_in_one_tool_round(unbound, monkeypatch, selector, permissions, view):
    catalogs = []

    def script(results):
        if 'select' not in results:
            return [_window_call('select', 'computer_request', **selector, permissions=permissions, view=view)]
        evidence = results['select']
        if 'act' in results and view == 'overview':
            assert evidence['superseded'] and evidence['pixelsFollow'] is False
            assert 'coordinateSpace' not in evidence
            return
        assert evidence['active'] and evidence['view'] == view
        assert evidence['pixelsFollow'] is (view == 'overview')
        if view == 'overview':
            assert evidence['coordinateSpace'] == 'image-pixels'
        if 'interact' not in permissions:
            assert 'focus' not in evidence
        elif 'act' not in results:
            args = dict(action='focus') if view == 'status' else dict(action='click', x=384, y=240)
            return [_window_call('act', 'computer_action', version=evidence['version'], **args)]

    requests = _window_turn(monkeypatch, script, catalogs=catalogs)
    assert requests[1][1] == ([(512, 384)] if view == 'overview' else [])
    assert 'SECRET' not in str(requests)
    assert ('computer_action' in catalogs[1]) is ('interact' in permissions)
    assert unbound.calls[:3] == ['native.targets', 'native.start', {'action': 'observe', 'view': view}]
    if 'interact' in permissions:
        assert len(requests) == 3 and not requests[2][1]
        assert requests[-1][0]['act']['executed']
        assert unbound.calls[3:] == ([{'action': 'focus'}] if view == 'status' else
                                    [{'action': 'click', 'x': 768, 'y': 480}])
    else:
        assert len(requests) == 2 and len(unbound.calls) == 3


@pytest.mark.parametrize('extra', [
    {'view': None}, {'view': False}, {'view': []}, {'view': {'view': 'status'}},
    {'view': 'changes'}, {'view': 'region'}, {'view': 'window'}, {'view': 'locate'},
    {'view': 'overview', 'control': 'Next'}, {'view': 'status', 'control': 'Grid'},
    {'view': 'status', 'x': 4}, {'view': 'overview', 'version': 7}, {'view': 'overview', 'after': 'changes'},
])
def test_reject_unsupported_first_views_before_selection(unbound, extra):
    args = dict(application='Test', permissions=['observe', 'interact'], **extra)
    result = json.loads(computer_tools.execute('computer_request', args))
    assert result['code'] == 'INVALID_OBSERVATION'
    assert not unbound.native.target and not unbound.calls


def test_view_is_advertised_and_bounded_before_selection(unbound):
    tool = next(t['function'] for t in computer_tools.declarations() if t['function']['name'] == 'computer_request')
    assert set(tool['parameters']['properties']['view']['enum']) == {*VIEWS, 'locate'}
    assert tool['parameters']['properties']['query']['maxLength'] == 64
    call = dict(application='Test', permissions=['observe'])
    for view in VIEWS:
        request = _window_call('select', 'computer_request', **call, view=view)
        observe = _window_call('read', 'computer_observe', view=view)
        assert computer_tools.capture_budget(request) == computer_tools.capture_budget(observe)
    assert not computer_tools.capture_budget(_window_call('select', 'computer_request', **call))
    label = {'view':'locate', 'query':'Export'}
    assert computer_tools.capture_budget(_window_call('select', 'computer_request', **call, **label)) == (
        computer_tools.capture_budget(_window_call('read', 'computer_observe', **label)))


def test_failed_first_view_does_not_leave_a_new_grant(unbound):
    unbound.override['data'] = ''
    receipt = json.loads(computer_tools.execute('computer_request', {
        'application': 'Test', 'permissions': ['observe', 'interact'], 'view': 'overview',
    }))
    assert receipt['ok'] is False and unbound.calls[-1] == 'native.stop'
    assert not unbound.native.target and not unbound.project()


def test_concurrent_selection_never_adopts_another_grant(unbound, monkeypatch):
    native = unbound.native
    original = native.start

    def claimed(*args, **kwargs):
        original(1, 12, ['observe', 'interact'], None, None)
        return original(*args, **kwargs)

    monkeypatch.setattr(native, 'start', claimed)
    receipt = json.loads(computer_tools.execute('computer_request', {
        'windowId': 1, 'ownerPid': 12, 'permissions': ['observe'], 'view': 'overview',
    }))
    assert receipt['code'] == 'APPLICATION_GRANT_CHANGED'
    assert unbound.calls == ['native.targets', 'native.start']
    assert native.target and unbound.project() is None


def test_a_late_capture_failure_cannot_close_the_replacement_window(unbound, local, monkeypatch):
    host = local[0].host
    original = host.request

    def replace(method, params=None):
        if method == 'native.observe':
            unbound.native.stop('desktop-handoff')
            unbound.native.start(1, 12, ['observe'], None, None)
        return original(method, params)

    monkeypatch.setattr(host, 'request', replace)
    receipt = json.loads(computer_tools.execute('computer_request', {
        'application': 'Test', 'permissions': ['observe', 'interact'], 'view': 'overview',
    }))
    assert receipt['ok'] is False
    assert unbound.native.target and unbound.native.status()['permissions'] == ['observe']
    assert unbound.calls.count('native.stop') == 1 and unbound.project() is None


def test_read_before_publication_is_not_actionable_and_a_new_read_retires_it(unbound):
    receipt = json.loads(computer_tools.execute('computer_request', {
        'application': 'Test', 'permissions': ['observe', 'interact'], 'view': 'overview',
    }))
    assert receipt['pixelsFollow']
    assert unbound.act(receipt['version'], action='click', x=0, y=0)['code'] == 'STALE_OBSERVATION'
    later = unbound.read(view='status')
    assert not later['pixelsFollow'] and unbound.project() is None
    assert unbound.act(receipt['version'], action='click', x=0, y=0)['code'] == 'STALE_OBSERVATION'
    assert not any(isinstance(c, dict) and c['action'] == 'click' for c in unbound.calls)


def test_same_batch_can_never_click_a_guessed_version(window, monkeypatch):
    # The already selected window advertises both tools. This reaches the
    # authorization check rather than Pi's earlier unknown-tool rejection.
    def script(results):
        if not results:
            return [_window_call('select', 'computer_request', windowId=1, ownerPid=12, permissions=['observe', 'interact'],
                                 view='overview'),
                    _window_call('guess', 'computer_action', action='click', version=2, x=1, y=2)]

    requests = _window_turn(monkeypatch, script)
    assert requests[1][1] == [(512, 384)]
    assert requests[1][0]['select']['version'] == 2
    assert requests[1][0]['guess']['code'] == 'STALE_OBSERVATION'
    assert window.calls == ['native.permissions', {'action': 'observe', 'view': 'overview'}]


def test_followup_read_keeps_only_the_latest_frame(unbound, monkeypatch):
    def script(results):
        if 'select' not in results:
            return [_window_call('select', 'computer_request', application='Test', permissions=['observe'],
                                 view='overview')]
        if 'new' not in results:
            return [_window_call('new', view='status')]

    requests = _window_turn(monkeypatch, script)
    assert requests[1][1] == [(512, 384)] and not requests[2][1]
    old = requests[-1][0]['select']
    assert old['superseded'] and old['pixelsFollow'] is False
    assert old['version'] == requests[1][0]['select']['version']


def test_text_only_first_view_keeps_focus_without_pixels(unbound, monkeypatch):
    from app.services import vision

    def text_only(*args):
        raise vision.VisionError('vision.disabled')

    monkeypatch.setattr(vision, 'require_enabled', text_only)
    tool = next(t['function'] for t in computer_tools.declarations() if t['function']['name'] == 'computer_request')
    assert tool['parameters']['properties']['view']['enum'] == ['status']
    assert 'query' not in tool['parameters']['properties']
    args = dict(application='Test', permissions=['observe', 'interact'])
    assert json.loads(computer_tools.execute('computer_request', dict(args, view='overview')))['ok'] is False
    assert not unbound.calls
    assert json.loads(computer_tools.execute('computer_request', dict(args, view='status')))['pixelsFollow'] is False
    assert unbound.project() is None


def test_failure_does_not_close_a_window_that_already_belonged_to_the_player(window):
    original = window.native.session_id
    window.override['data'] = ''
    receipt = json.loads(computer_tools.execute('computer_request', {
        'windowId': 1, 'ownerPid': 12, 'permissions': ['observe', 'interact'], 'view': 'overview',
    }))
    assert receipt['ok'] is False and window.native.session_id == original
    assert not window.project() and 'native.stop' not in window.calls


def test_revoke_between_selection_and_delivery_discards_the_first_frame(unbound):
    receipt = json.loads(computer_tools.execute('computer_request', {
        'application': 'Test', 'permissions': ['observe', 'interact'], 'view': 'overview',
    }))
    unbound.native.stop('desktop-handoff')
    with pytest.raises(computer_tools.vision.VisionError, match='computer.revoked'):
        unbound.project()
    assert unbound.project() is None
    assert not unbound.act(receipt['version'], action='click', x=0, y=0).get('ok')
    assert not any(isinstance(c, dict) and c['action'] == 'click' for c in unbound.calls)
