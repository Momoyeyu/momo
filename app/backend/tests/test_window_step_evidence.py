"""Only the response to a projected frame may issue input using its pixels."""
import pytest

from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401


def clicks(window):
    return [command for command in window.calls if isinstance(command, dict) and command['action'] == 'click']


@pytest.mark.parametrize('readback', [False, True])
def test_intervening_lookup_retires_image_input_but_preserves_effect_receipts(window, monkeypatch, readback):
    window.delta = {'x': 30, 'y': 40, 'width': 240, 'height': 110}
    frame = 'moved' if readback else 'first'

    def script(results):
        if 'first' not in results:
            return [_window_call('first', view='overview')]
        if readback and 'moved' not in results:
            return [_window_call('moved', 'computer_action', action='key', key='tab',
                                 version=results['first']['version'], after='changes')]
        if 'targets' not in results:
            return [_window_call('targets', 'computer_targets', plugin='computer')]
        if 'stale' not in results:
            return [_window_call('stale', 'computer_action', action='click', x=8, y=8,
                                 version=results[frame]['version'])]

    requests = _window_turn(monkeypatch, script)
    assert not clicks(window)
    assert requests[-1][0]['stale']['code'] == 'STALE_OBSERVATION'
    assert len(requests[-3][1]) == 1 and requests[-3][0][frame]['pixelsFollow']
    results, images = requests[-2]
    assert not images and results[frame]['superseded'] and not results[frame]['pixelsFollow']
    if readback:
        assert results[frame]['executed'] and results[frame]['verified'] is False


def test_lookup_in_the_same_batch_does_not_retire_a_frame_before_delivery(window, monkeypatch):
    def script(results):
        if not results:
            return [_window_call('pic', view='overview'), _window_call('lookup', 'computer_targets')]
        if 'click' not in results:
            return [_window_call('click', 'computer_action', action='click', x=8, y=8,
                                 version=results['pic']['version'])]

    requests = _window_turn(monkeypatch, script)
    assert requests[1][0]['pic']['pixelsFollow'] and len(requests[1][1]) == 1
    assert len(clicks(window)) == 1 and requests[-1][0]['click']['executed']


def test_fresh_image_after_an_intervening_lookup_restores_only_its_own_input(window, monkeypatch):
    def script(results):
        if 'old' not in results:
            return [_window_call('old', view='overview')]
        if 'lookup' not in results:
            return [_window_call('lookup', 'computer_targets')]
        if 'new' not in results:
            return [_window_call('new', view='overview')]
        if 'click' not in results:
            return [_window_call('click', 'computer_action', action='click', x=13, y=20,
                                 version=results['new']['version'])]

    requests = _window_turn(monkeypatch, script)
    assert [len(images) for _, images in requests] == [0, 1, 0, 1, 0]
    refreshed = requests[3][0]
    assert refreshed['old']['superseded'] and refreshed['new']['pixelsFollow']
    assert len(clicks(window)) == 1 and requests[-1][0]['click']['executed']


def test_expiry_between_read_and_prepare_never_advertises_an_absent_image(window, monkeypatch):
    from app.services import computer_tools, llm, turn
    from app.services.run_context import current_run

    get_budget = computer_tools.observation_budget
    expired = []
    provider_calls = []

    def expire_before_reservation():
        if get_budget():
            expired.append(current_run.get())
            computer_tools.discard_observation()
        return get_budget()

    def provider(_cfg, messages, **kwargs):
        provider_calls.append(1)
        if len(provider_calls) == 1:
            yield {'type': 'tool_calls', 'calls': [_window_call('pic', view='overview')]}
        else:
            yield {'type': 'text', 'delta': 'A picture was received.'}

    monkeypatch.setattr(computer_tools, 'observation_budget', expire_before_reservation)
    monkeypatch.setattr(llm, 'chat_stream', provider)
    events = list(turn.run_turn('Inspect the synthetic window.', run_id=current_run.get()))
    assert expired == [current_run.get()]
    assert len(provider_calls) == 1
    assert any(e.get('message') == 'computer.observationExpired' for e in events)
    assert not clicks(window)


@pytest.mark.parametrize("expiry", [False, True])
def test_page_reference_cannot_authorize_input_or_replace_a_missing_frame(window, local, monkeypatch, expiry):
    """Pi can page a large receipt in between capture and its first projection."""
    import re
    from app.services import computer_tools, llm, turn
    from app.services.run_context import current_run

    window.native.stop()
    window.calls.clear()
    host = local[0].host
    original = host.request

    def start(method, params=None):
        result = original(method, params)
        if method == 'native.start':
            result['observationProtocol'] = 1
        return result

    prepare = turn.RequestBudget.prepare
    compacted = []
    requests = []

    def budget(self, tools, **kwargs):
        if not compacted and computer_tools.observation_budget():
            compacted.append(True)
            if expiry:
                computer_tools.discard_observation()
            return 4, False
        return prepare(self, tools, **kwargs)

    def provider(_cfg, messages, **_kwargs):
        requests.append(messages)
        if len(requests) == 1:
            yield {'type':'tool_calls', 'calls':[_window_call('pic', 'computer_request', application='Test',
                                                              permissions=['observe','interact'], view='overview')]}
        elif len(requests) == 2 and not expiry:
            assert window.native.observation is None
            pointer, = [row['content'] for row in messages if row['role'] == 'tool']
            entry = re.search(r'entryId=([a-f0-9-]+)', pointer).group(1)
            yield {'type':'tool_calls', 'calls':[_window_call('page', 'harness_result_read', entryId=entry)]}
        else:
            yield {'type':'text', 'delta':'Done.'}

    monkeypatch.setattr(host, 'request', start)
    monkeypatch.setattr(turn.RequestBudget, 'prepare', budget)
    monkeypatch.setattr(llm, 'chat_stream', provider)
    events = list(turn.run_turn('Inspect the synthetic window.', run_id=current_run.get()))
    assert compacted and not clicks(window)
    assert not computer_tools.observation_budget()
    if expiry:
        assert len(requests) == 1
        assert any(e.get('message') == 'computer.observationExpired' for e in events)
    else:
        assert len(requests) == 3
        receipt, = [row['content'] for row in requests[1] if row['role'] == 'tool']
        assert re.search(r'entryId=[a-f0-9-]+', receipt)
        assert 'image_url' in str(requests[1])
        assert 'image_url' not in str(requests[2])
        page, = [row['content'] for row in requests[2] if row.get('tool_call_id') == 'page']
        assert 'version' in page
        assert window.native.observation is None
