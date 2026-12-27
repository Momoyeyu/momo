"""Window-relative teaching gestures. Only synthetic pictures and a fake native host."""
import itertools

import pytest

from app.services import computer_tools
from test_local_computer_attention import local, window, _window_call, _window_turn


SHOWN = {'indicated': True, 'executed': False, 'verified': False}


@pytest.fixture
def guided(window, local, monkeypatch):
    runtime, native, *_ = local
    original = runtime.host.request
    window.reply = {**SHOWN, 'verified': True, 'path': 'PRIVATE', 'version': 99}

    def request(method, params=None):
        if method == 'native.action':
            window.calls.append(params['command'])
            return window.reply
        return original(method, params)

    monkeypatch.setattr(runtime.host, 'request', request)
    native.can_guide = True
    return window


def test_guide_capability_requires_exact_protocol_and_visual_interaction(window, local, monkeypatch):
    runtime, native, *_ = local
    original = runtime.host.request
    capability = None

    def request(method, params=None):
        result = original(method, params)
        if method == 'native.start':
            return {**result, 'observationProtocol': 1, 'guideProtocol': capability}
        return result

    monkeypatch.setattr(runtime.host, 'request', request)

    def actions():
        for tool in computer_tools.declarations():
            if tool['function']['name'] == 'computer_action':
                return tool['function']['parameters']['properties']
        return {}

    for capability, interact in itertools.product((0, 1, 2, True, '1', None), (False, True)):
        native.stop()
        grant = ['observe', 'interact'] if interact else ['observe']
        native.start(1, 12, grant, None, None)
        allowed = interact and type(capability) is int and capability == 1
        props = actions()
        assert native.can_guide is allowed
        assert ('guide' in props.get('action', {}).get('enum', [])) is allowed
        assert ('shape' in props) is allowed
        assert computer_tools.declarations(source='qq') == []
        native.text_only = True
        assert 'guide' not in actions().get('action', {}).get('enum', [])
        native.text_only = False
    native.stop()
    assert not native.can_guide


@pytest.mark.parametrize('options, expected', [
    ({}, {'shape': 'circle'}),
    ({'shape': 'circle'}, {'shape': 'circle'}),
    ({'shape': 'arrow'}, {'shape': 'arrow'}),
    ({'shape': 'box', 'width': 80, 'height': 50}, {'shape': 'box', 'width': 40, 'height': 25}),
])
def test_pi_guide_projects_detail_once_and_blocks_batched_click(guided, monkeypatch, options, expected):
    def script(results):
        if 'overview' not in results:
            return [_window_call('overview', view='overview')]
        if 'detail' not in results:
            return [_window_call('detail', view='region', version=results['overview']['version'],
                                 x=20, y=10, width=80, height=40)]
        if 'guide' not in results:
            version = results['detail']['version']
            return [_window_call('guide', 'computer_action', action='guide', version=version,
                                 x=40, y=30, **options),
                    _window_call('click', 'computer_action', action='click', version=version, x=40, y=30)]

    requests = _window_turn(monkeypatch, script)
    assert requests[1][1] == [(512, 384)] and requests[2][1] == [(320, 160)]
    results, images = requests[-1]
    assert not images and results['guide'] == SHOWN
    assert results['click']['code'] == 'TOOL_UNAVAILABLE'
    assert guided.calls[2:] == [{'action': 'guide', 'x': 60, 'y': 35, **expected}]
    receipt = guided.native.last_input.summary()
    assert receipt['action'] == 'guide' and receipt['outcome'] == 'indicated'
    assert not {'x', 'y', 'shape', 'version', 'width', 'height'} & receipt.keys()


@pytest.mark.parametrize('view', ['overview', 'window', 'locate', 'region', 'changes'])
def test_guide_uses_only_the_published_image_bounds_and_expires(guided, view):
    guided.native.can_locate = True
    if view in ('region', 'changes'):
        base = guided.read(view='overview')['version']
        guided.project()
        guided.delta = {'x': 576, 'y': 64, 'width': 256, 'height': 256}
        extra = {'version': base}
        if view == 'region':
            extra.update(x=20, y=10, width=80, height=40)
    else:
        extra = {'query': 'レイヤー'} if view == 'locate' else {}
    seen = guided.read(view=view, **extra)
    version = seen['version']
    act = lambda **fields: guided.act(version, action='guide', **fields)
    assert act(x=20, y=20)['code'] == 'STALE_OBSERVATION'
    w, h = guided.project()
    for x, y in [(w, 0), (0, h), (-1, 0), (0, -1)]:
        assert act(x=x, y=y)['ok'] is False
    for x, y in [(w-3, 10), (10, h-3)]:
        assert act(x=x, y=y, shape='box', width=12, height=12)['ok'] is False
    assert act(x=w/2, y=h/2, shape='arrow') == SHOWN
    assert act(x=w/2, y=h/2)['code'] == 'STALE_OBSERVATION'
    assert len([call for call in guided.calls if call.get('action') == 'guide']) == 1


def test_guide_shape_and_effect_fields_are_closed(guided):
    version = guided.read(view='overview')['version']
    guided.project()
    for bad in [
        {'x': True}, {'y': '3'}, {'x': float('inf')}, {'y': float('nan')},
        {'shape': True}, {'shape': {}}, {'shape': None}, {'shape': 'press'},
        {'shape': 'circle', 'width': 4}, {'shape': 'arrow', 'height': 5},
        {'shape': 'box'}, {'shape': 'box', 'height': 4},
        *({'shape': 'box', 'width': w, 'height': h} for w,h in [
            (True, 8), (40, None), (0, 4), (-40, 10), (1, 1), (300, 5), (125, 125),
            (float('inf'), 15), (12, float('nan')),
        ]),
        *({key: val} for key, val in [
            ('checked', True), ('key', 'enter'), ('text', '開く'), ('query', 'Delete'),
            ('after', 'status'), ('after', 'changes'), ('color', 'black'), ('pointerProof', {}),
        ]),
    ]:
        args = {'action': 'guide', 'x': 20, 'y': 20, **bad}
        assert guided.act(version, **args)['ok'] is False, bad
    assert len(guided.calls) == 1
    assert guided.act(version, action='guide', x=20, y=20) == SHOWN


@pytest.mark.parametrize('reply', [{'ok': True}, {'executed': True, 'indicated': True},
                                    {'executed': False, 'indicated': 1}, {'indicated': True}])
def test_an_uncertain_guide_is_never_called_an_input_or_retried(guided, reply, monkeypatch):
    guided.reply = reply

    def script(results):
        if 'read' not in results:
            return [_window_call('read', view='overview')]
        if 'guide' not in results:
            version = results['read']['version']
            return [_window_call('guide', 'computer_action', action='guide', version=version, x=33, y=33),
                    _window_call('again', 'computer_action', action='click', version=version, x=33, y=33)]

    results = _window_turn(monkeypatch, script)[-1][0]
    assert results['guide']['ok'] is False and 'indicated' not in results['guide']
    assert results['again']['code'] == 'TOOL_UNAVAILABLE'
    assert [call['action'] for call in guided.calls] == ['observe', 'guide']


def test_guide_disallows_unpublished_empty_and_superseded_versions(guided):
    def guide(version):
        return guided.act(version, action='guide', x=30, y=20)

    first = guided.read(view='overview')['version']
    guided.project()
    second = guided.read(view='changes', version=first)['version']
    assert guided.project() is None
    guided.native.publish_status(second)
    assert guide(first)['ok'] is False
    assert guide(second)['ok'] is False
    status = guided.read(view='status')['version']
    guided.native.publish_status(status)
    assert guide(status)['ok'] is False
    fresh = guided.read(view='overview')['version']
    guided.project()
    guided.native.observation['observed'] -= 16
    assert guide(fresh)['ok'] is False
    assert not any(call['action'] == 'guide' for call in guided.calls)


def test_guide_requires_visual_mode_and_negotiation(guided):
    version = guided.read(view='overview')['version']
    guided.project()
    guided.native.can_guide = False
    assert guided.act(version, action='guide', x=25, y=25)['ok'] is False
    guided.native.can_guide = True
    guided.native.text_only = True
    assert guided.act(version, action='guide', x=25, y=25)['ok'] is False
    guided.native.text_only = False
    guided.native.grant['capabilities'] = ['observe']
    assert guided.act(version, action='guide', x=25, y=25)['ok'] is False
    assert len(guided.calls) == 1
