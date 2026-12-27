"""One model tool call can select an explicit window and show an exact label."""
from itertools import product
import json

import pytest

from app.services import computer_tools, vision
from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401
from test_window_first_view import SELECTORS, PERMISSIONS, unbound  # noqa: F401


@pytest.fixture
def searchable(unbound, local, monkeypatch):
    host = local[0].host
    send = host.request

    def locate(method, params=None):
        result = send(method, params)
        if method == 'native.start':
            result['locateProtocol'] = 1
        return result

    monkeypatch.setattr(host, 'request', locate)
    unbound.override.update(recognizedText='SECRET', signature='SECRET', title='SECRET')
    return unbound


def first(**updates):
    args = dict(application='Test', permissions=['observe'], view='locate', query='Export')
    return {**args, **updates}


@pytest.mark.parametrize('selector,permissions', list(product(SELECTORS, PERMISSIONS)))
def test_select_and_find_one_label_without_sending_an_overview(searchable, monkeypatch, selector, permissions):
    def script(results):
        if not results:
            return [_window_call('find', 'computer_request', **selector, permissions=permissions,
                                 view='locate', query='  导出文件  ')]
        if 'interact' in permissions and 'click' not in results:
            hit = results['find']
            return [_window_call('click', 'computer_action', version=hit['version'], action='click',
                                 x=hit['labelRect']['x'], y=hit['labelRect']['y'])]

    requests = _window_turn(monkeypatch, script)
    hit = requests[1][0]['find']
    assert hit['active'] and hit['match'] == 'unique' and hit['view'] == 'locate'
    assert hit['labelRect'] == {'x':130,'y':110,'width':26,'height':11}
    assert hit['coordinateSpace'] == 'image-pixels' and hit['pixelsFollow']
    assert not {'query','recognizedText','bounds','sourceWidth','sourceRect','path'} & hit.keys()
    assert 'SECRET' not in str(requests)
    assert [size for _, images in requests for size in images] == [(512,330)]
    assert searchable.calls[:3] == ['native.targets','native.start',
                                  {'action':'observe','view':'locate','query':'导出文件'}]
    if 'interact' in permissions:
        assert len(requests) == 3 and requests[-1][0]['click']['executed']
        assert searchable.calls[3:] == [{'action':'click', 'x':300, 'y':220}]
    else:
        assert len(requests) == 2 and len(searchable.calls) == 3


@pytest.mark.parametrize('match', ['missing', 'ambiguous', 'unavailable'])
def test_negative_label_search_has_no_fallback_or_input_version(searchable, monkeypatch, match):
    searchable.override.update(match=match, data='SECRET')
    notes = []

    def script(results):
        if not results:
            return [_window_call('find', 'computer_request', **first())]

    requests = _window_turn(monkeypatch, script, notes=notes)
    hit = requests[-1][0]['find']
    assert hit['active'] and hit['match'] == match and hit['pixelsFollow'] is False
    assert not {'version','labelRect','coordinateSpace'} & hit.keys()
    assert len(requests) == 2 and not requests[-1][1] and not searchable.native.observation
    assert len(notes[1]) == 1 and 'Do not call another tool' in notes[1][0]
    assert 'SECRET' not in str(requests) and 'Export' not in str(notes)
    assert len(searchable.calls) == 3


@pytest.mark.parametrize('match', ['unique', 'missing', 'ambiguous', 'unavailable'])
def test_one_turn_lookup_delivers_the_crop_or_guidance_before_closing(searchable, local, monkeypatch, match):
    from test_window_turn_release import install_stop_ack

    install_stop_ack(local, monkeypatch)
    searchable.override['match'] = match
    notes = []

    def script(results):
        if not results:
            return [_window_call('find', 'computer_request', **first(releaseAtEnd=True))]
        assert 'native.stop' not in searchable.calls
        assert results['find']['releaseAtEnd'] is True

    requests = _window_turn(monkeypatch, script, notes=notes)
    assert len(requests) == 2
    assert requests[1][0]['find']['match'] == match
    assert requests[1][1] == ([(512,330)] if match == 'unique' else [])
    assert len(notes[1]) == (0 if match == 'unique' else 1)
    assert searchable.calls.count('native.stop') == 1
    assert not searchable.native.target and not searchable.native.stop_unconfirmed


@pytest.mark.parametrize('extra', [
    {'query':None}, {'query':'  '}, {'query':[]}, {'query':'a\nb'}, {'query':'a\u200bb'},
    {'query':'a'*65}, {'query':' ' + 'a'*64}, {'control':'Save'}, {'view':'overview'}, {'view':'status'}, {'x':0},
    {'version':1}, {'after':'changes'}, {'waitMs':100}, {'foreground':True},
])
def test_invalid_first_label_never_selects_or_reserves_pixels(unbound, extra):
    args = first(**extra)
    if 'foreground' in extra:
        del args['application']
    assert not computer_tools.capture_budget(_window_call('bad', 'computer_request', **args))
    result = json.loads(computer_tools.execute('computer_request', args))
    assert result['code'] == 'INVALID_OBSERVATION' and not unbound.calls


def test_legacy_helper_never_falls_back_to_a_broader_image(unbound):
    result = json.loads(computer_tools.execute('computer_request', first()))
    assert result['code'] == 'INVALID_OBSERVATION'
    assert unbound.calls == ['native.targets', 'native.start', 'native.stop']
    assert not unbound.native.target and not computer_tools.observation_budget()


@pytest.mark.parametrize('label', ['保存', 'Export file', '書き出す'])
@pytest.mark.parametrize('combined,rounds', [(False, 3), (True, 2)])
def test_same_crop_and_native_requests_with_one_less_model_step(searchable, monkeypatch, label, combined, rounds):
    # Every arm starts a new Pi session. Never replay the other arm's journal.
    def script(results):
        if not results:
            crop = {'view':'locate','query':label} if combined else {}
            return [_window_call('select', 'computer_request', application='Test', permissions=['observe'], **crop)]
        if not combined and 'label' not in results:
            return [_window_call('label',view='locate',query=label)]

    phases = _window_turn(monkeypatch, script)
    results, images = phases[-1]
    hit = results['select' if combined else 'label']
    assert len(phases) == rounds and not any(pixels for _, pixels in phases[:-1])
    assert images == [(512, 330)] and hit['coordinateSpace'] == 'image-pixels'
    assert hit['labelRect'] == {'x':130,'y':110,'width':26,'height':11}
    assert searchable.calls == ['native.targets','native.start',{'action':'observe','view':'locate','query':label}]


def test_text_only_model_cannot_select_a_window_by_label(searchable, monkeypatch):
    def disabled(*_):
        raise vision.VisionError('vision.disabled')

    monkeypatch.setattr(vision, 'require_enabled', disabled)
    result = json.loads(computer_tools.execute('computer_request', first()))
    assert not result.get('active') and not searchable.calls


def test_select_and_find_does_not_let_a_same_batch_guess_trigger_input(window, monkeypatch):
    # An already selected window offers both tools in the first model request.
    window.native.can_locate = True

    def script(results):
        if not results:
            return [_window_call('find', 'computer_request', windowId=1, ownerPid=12,
                                 permissions=['observe','interact'], view='locate', query='Export'),
                    _window_call('click', 'computer_action', version=2, action='click', x=130, y=110)]

    results, images = _window_turn(monkeypatch, script)[-1]
    assert results['find']['version'] == 2 and images == [(512, 330)]
    assert results['click']['code'] == 'STALE_OBSERVATION'
    assert window.calls == ['native.permissions', {'action':'observe', 'view':'locate','query':'Export'}]
