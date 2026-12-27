"""The foreground read has no title inventory and confers no input grant."""
import json
from itertools import product
from types import SimpleNamespace

import pytest

from app.services import computer_tools, vision, window_input
from app.services.app_permissions import BROWSER_BUNDLES
from app.core.plugin_host import HostError
from test_local_computer_attention import local, window, _window_call, _window_turn


@pytest.fixture
def front(window, local, monkeypatch):
    core, native, _, permissions, _ = local
    native.stop()
    window.calls.clear()
    seen = []
    probe = SimpleNamespace(requests=seen, protocol=1, start_protocol=1, helper=1, count=1,
                            bundle='test.app', screen=True, ax=True, window=window,
                            permissions=permissions, native=native, read_error=None,
                            proof={}, verify=None, bounds=dict(x=40, y=-120, width=1024, height=768))
    original = core.host.request

    def host(method, params=None):
        seen.append((method, params))
        if method == 'native.observe' and probe.read_error:
            raise HostError(probe.read_error)
        answer = original(method, params)
        if method == 'native.targets':
            verifying = params.get('foreground') and 'windowId' in params
            if verifying and probe.verify:
                probe.verify()
            fields = probe.proof if verifying else {}
            return dict(answer, foregroundProtocol=probe.protocol, observationProtocol=probe.helper,
                        screenPermission=probe.screen, inputPermission=probe.ax, targets=[
                            dict(answer['targets'][0], title='PRIVATE', bundleId=probe.bundle,
                                 windowId=1+i, bounds=probe.bounds) | fields
                            for i in range(probe.count)])
        if method == 'native.start':
            return dict(answer, observationProtocol=probe.helper, foregroundProtocol=probe.start_protocol)
        return answer

    monkeypatch.setattr(core.host, 'request', host)
    probe.choose = lambda **fields: json.loads(computer_tools.execute('computer_request', {
        'foreground':True, 'permissions':['observe'], 'view':'overview', **fields,
    }))
    return probe


@pytest.mark.parametrize('view', ['status', 'overview'])
def test_no_inventory_and_no_input_even_if_the_user_has_control_permissions(front, monkeypatch, view):
    front.permissions.block('excluded.app', 'PRIVATE', True)
    tools = {t['function']['name']:t['function'] for t in computer_tools.declarations()}
    assert tools['computer_request']['parameters']['properties']['foreground'] == {'type':'boolean','enum':[True]}
    catalogs = []

    def script(results):
        if not results:
            return [_window_call('here', 'computer_request', foreground=True, view=view, permissions=['observe'])]

    requests = _window_turn(monkeypatch, script, catalogs=catalogs)
    assert len(requests) == 2
    assert 'computer_action' not in catalogs[1]
    receipt = requests[1][0]['here']
    assert receipt['target'] == {'name':'Test','windowId':1,'ownerPid':12}
    assert receipt['permissions'] == ['observe']
    assert receipt['view'] == view and receipt['pixelsFollow'] is (view == 'overview')
    assert requests[1][1] == ([(512,384)] if view == 'overview' else [])
    assert 'PRIVATE' not in str(requests) and '/Applications/' not in str(requests)
    assert [m for m,_ in front.requests] == ['native.targets','native.start','native.observe','native.targets']
    first, second = (p for _,p in front.requests[:2])
    assert first == {'foreground':True,'blocked':sorted(BROWSER_BUNDLES | {'excluded.app'})}
    assert second['foreground'] is True and second['blocked'] == first['blocked']
    assert front.requests[-1][1] == {**first, 'windowId': 1, 'ownerPid': 12}
    assert front.window.act(receipt['version'], action='click', x=2, y=2)['ok'] is False
    assert not any(m == 'native.action' for m,_ in front.requests)


def publish(front, receipt):
    if receipt['view'] == 'status':
        return front.native.publish_status(receipt['version'])
    return front.window.project()


@pytest.mark.parametrize('view', ['status', 'overview'])
@pytest.mark.parametrize('loss', [
    'foreground', 'screen', 'ax', 'ambiguous', 'missing', 'legacy', 'window', 'pid', 'bundle',
    'path', 'move', 'resize', 'bad-bounds',
])
def test_publication_requires_the_same_focused_window_after_capture(front, view, loss):
    receipt = front.choose(view=view)
    assert receipt['view'] == view
    assert [m for m, _ in front.requests] == ['native.targets','native.start','native.observe']
    if loss == 'foreground':
        def lost():
            raise HostError('TARGET_NOT_FOREGROUND')
        front.verify = lost
    elif loss in ('screen', 'ax'):
        setattr(front, loss, False)
    elif loss in ('missing', 'ambiguous'):
        front.count = 0 if loss == 'missing' else 2
    elif loss == 'legacy':
        front.protocol = True
    else:
        front.proof = {
            'window': {'windowId': 10}, 'pid': {'ownerPid': 18},
            'bundle': {'bundleId': 'other.app'}, 'path': {'path': '/PRIVATE/replacement'},
            'move': {'bounds': dict(front.bounds, x=41)}, 'resize': {'bounds': dict(front.bounds, height=777)},
            'bad-bounds': {'bounds': dict(front.bounds, width=float('nan'))},
        }[loss]
    with pytest.raises(vision.VisionError, match='computer.revoked'):
        publish(front, receipt)
    assert front.native.handed_back() and not front.native.target
    assert front.native.observation is front.native.projection is front.native.baseline is None
    assert front.requests[-1] == ('native.stop', None)
    assert sum(m == 'native.observe' for m,_ in front.requests) == 1
    assert not computer_tools.observation_budget()


def test_policy_change_during_confirmation_still_wins(front):
    receipt = front.choose()
    front.verify = lambda: front.permissions.block('test.app', 'Fixture', True)
    with pytest.raises(vision.VisionError, match='computer.revoked'):
        publish(front, receipt)
    assert front.native.handed_back() and not front.native.target


@pytest.mark.parametrize('view', ['status', 'overview'])
def test_locally_revoked_scope_retires_without_another_system_query(front, view):
    receipt = front.choose(view=view)
    front.permissions.block('test.app', 'Fixture', True)
    with pytest.raises(vision.VisionError, match='computer.revoked'):
        publish(front, receipt)
    assert front.native.handed_back() and not front.native.target
    assert [m for m, _ in front.requests] == ['native.targets','native.start','native.observe','native.stop']


def test_focus_lost_while_materializing_other_images_cannot_reach_the_provider(front, monkeypatch):
    from app.core import state
    assert front.choose()['pixelsFollow']

    def materialize(*_):
        front.proof = {'windowId': 99}
        return []

    monkeypatch.setattr(vision, 'materialize', materialize)
    with pytest.raises(vision.VisionError, match='computer.revoked'):
        computer_tools.project([], state.load()['settings']['llm'], materialize=True, require_observation=True)
    assert not front.native.target and not computer_tools.observation_budget()
    assert not any(m == 'native.action' for m,_ in front.requests)


def test_expired_pending_status_stops_before_any_foreground_probe(front):
    receipt = front.choose(view='status')
    front.native.observation['observed'] -= 16
    before = len(front.requests)
    for version in (True, receipt['version'] + 1):
        front.native.publish_status(version)
    assert len(front.requests) == before and front.native.target
    with pytest.raises(vision.VisionError, match='computer.revoked'):
        publish(front, receipt)
    assert front.native.handed_back() and not front.native.target
    assert front.requests[before:] == [('native.stop', None)]


def test_replayed_status_is_not_a_new_foreground_publication(front):
    receipt = front.choose(view='status')
    publish(front, receipt)
    front.native.observation['observed'] -= 16
    before = len(front.requests)
    publish(front, receipt)
    assert len(front.requests) == before and front.native.target
    assert not front.native.handed_back()


def test_expired_status_on_a_named_window_neither_unlocks_input_nor_revokes(front):
    front.native.start(1, 12, ['observe', 'interact'], None, None)
    receipt = front.window.read(view='status')
    front.native.observation['observed'] -= 16
    before = len(front.requests)
    publish(front, receipt)
    assert front.native.observation['pending'] and front.native.target
    assert len(front.requests) == before and not front.native.handed_back()


@pytest.mark.parametrize('view', ['status', 'overview'])
def test_expiry_during_foreground_confirmation_is_not_a_fresh_frame(front, view):
    receipt = front.choose(view=view)
    def expire():
        front.native.observation['observed'] -= 16
    front.verify = expire
    with pytest.raises(vision.VisionError, match='computer.revoked'):
        publish(front, receipt)
    assert not front.native.target and not front.native.projection


def test_a_newer_read_of_the_same_window_survives_a_late_proof(front):
    first = front.choose()
    latest = {}
    def replace():
        front.verify = None
        latest.update(front.window.read(view='overview'))
    front.verify = replace
    with pytest.raises(vision.VisionError, match='computer.revoked'):
        publish(front, first)
    assert latest['version'] != first['version']
    assert not front.native.handed_back() and front.native.target
    assert publish(front, latest) == (512, 384)
    assert not any(m == 'native.stop' for m, _ in front.requests)


@pytest.mark.parametrize('lost', [True, False])
def test_late_confirmation_cannot_stop_a_replacement_binding(front, lost):
    from concurrent.futures import ThreadPoolExecutor

    receipt = front.choose()
    native = front.native
    first = native.generation
    with ThreadPoolExecutor(max_workers=1) as worker:
        def replace():
            # The scoped query must not hold the lock used by emergency stop.
            worker.submit(native.stop).result(timeout=2)
            native.start(1, 12, ['observe'], None, None)
            if lost:
                raise HostError('TARGET_NOT_FOREGROUND')
        front.verify = replace
        with pytest.raises(vision.VisionError, match='computer.revoked'):
            publish(front, receipt)
    assert native.generation > first and native.target and not native.handed_back()
    assert sum(m == 'native.stop' for m,_ in front.requests) == 1


def test_only_the_actual_projection_checks_focus_and_no_normal_read_is_widened(front):
    receipt = front.choose()
    for _ in range(3):
        assert computer_tools.observation_budget()
    assert len(front.requests) == 3
    assert publish(front, receipt) == (512, 384)
    assert front.requests[-1][1] == dict(foreground=True, blocked=sorted(BROWSER_BUNDLES), windowId=1, ownerPid=12)
    front.native.stop()
    front.native.start(1, 12, ['observe'], None, None)
    front.requests.clear()
    assert front.window.read(view='overview')['pixelsFollow']
    assert front.window.project() == (512,384)
    assert [m for m,_ in front.requests] == ['native.observe']


@pytest.mark.parametrize('extra', [
    {'foreground':False}, {'foreground':1}, {'foreground':'yes'}, {'foreground':None},
    {'permissions':['observe','interact']}, {'application':'Test'}, {'windowId':1,'ownerPid':12},
    {'control':'OK'}, {'blocked':[]}, {'action':'targets'}, {'view':'window'}, {'view':'control'},
])
def test_mixed_or_writable_foreground_rejected_before_discovery(front, extra):
    assert front.choose(**extra)['ok'] is False
    assert not front.requests and not front.native.target


def test_foreground_requires_a_first_read(front):
    receipt = json.loads(computer_tools.execute('computer_request', {'foreground':True,'permissions':['observe']}))
    assert receipt['ok'] is False and not front.requests


@pytest.mark.parametrize('field, value', [('protocol',None), ('protocol',True), ('protocol',2),
    ('count',2), ('count',0), ('helper',0), ('ax',False), ('screen',False),
    ('start_protocol', None), ('start_protocol', True), ('start_protocol', 0)])
def test_failed_or_legacy_discovery_never_falls_back_to_the_inventory(front, field, value):
    setattr(front,field,value)
    receipt = front.choose()
    assert receipt['ok'] is False and not front.native.target and not front.window.project()
    assert not any(m == 'native.observe' for m,_ in front.requests)
    assert [p.get('foreground') for m,p in front.requests if m == 'native.targets'] == [True]
    assert 'PRIVATE' not in str(receipt)


@pytest.mark.parametrize('plugin,browser,granted', list(product(['computer','browser'], [True,False], [True,False])))
def test_browser_scope_is_still_independent(front, plugin, browser, granted):
    front.permissions.consent(granted, 'browser')
    if browser:
        front.bundle = 'com.apple.Safari'
    receipt = front.choose(plugin=plugin)
    allowed = (browser and granted) or (not browser and plugin == 'computer')
    assert (receipt.get('active') is True) is allowed
    assert any(m == 'native.observe' for m,_ in front.requests) is allowed
    assert 'PRIVATE' not in str(receipt)


def test_blocked_foreground_is_not_replaced_by_the_window_beneath_it(front):
    front.permissions.block('test.app', 'Test', True)
    assert front.choose()['ok'] is False
    assert not front.native.target
    assert [m for m,_ in front.requests] == ['native.targets']


@pytest.mark.parametrize('reason', ['TARGET_NOT_FOREGROUND','TARGET_GONE','TARGET_MOVED','FOCUS_CHANGED'])
def test_lost_focus_before_first_frame_cannot_leak_pixels_or_auto_rebind(front, reason):
    front.read_error = reason
    receipt = front.choose()
    assert receipt['ok'] is False and 'target' not in receipt
    assert not front.native.target and front.window.project() is None
    assert sum(m == 'native.targets' for m,_ in front.requests) == 1


def test_failed_foreground_selection_stops_the_entire_batch(front, monkeypatch):
    front.count = 0

    def script(results):
        if not results:
            return [
                _window_call('here', 'computer_request', foreground=True, view='overview', permissions=['observe']),
                _window_call('list', 'computer_targets'),
                _window_call('other', 'computer_request', application='Test', permissions=['observe']),
            ]

    results, images = _window_turn(monkeypatch, script)[-1]
    assert not images and results['here']['ok'] is False
    assert results['list']['code'] == results['other']['code'] == 'TOOL_UNAVAILABLE'
    assert [m for m,_ in front.requests] == ['native.targets']


def test_foreground_selector_contract():
    # Cross all supported selector, read, scope and permission combinations
    # plus malformed alternatives. No system or model calls in this matrix.
    flags = [True, False, 0, 1, 'true', None, [], {}]
    selectors = [{}, {'application':'Test'}, {'windowId':1}, {'ownerPid':2}, {'windowId':1,'ownerPid':2}]
    views = [None,'window','overview','status','changes','region','control','locate','']
    scopes = [None,'browser','computer','game','other']
    permissions = [[], ['observe'], ['interact'], ['observe','interact'], ['observe','observe']]
    accepted = []
    for flag, other, view, plugin, grant in product(flags, selectors, views, scopes, permissions):
        args = dict(foreground=flag, permissions=grant, **other)
        if view is not None:
            args['view'] = view
        if plugin is not None:
            args['plugin'] = plugin
        valid = (flag is True and not other and view in ('overview','status') and
                 plugin in (None,'browser','computer') and grant == ['observe'])
        try:
            window_input.parse_request(args)
        except ValueError:
            assert not valid, args
        else:
            assert valid, args
            accepted.append(args)
    assert len(accepted) == 6
