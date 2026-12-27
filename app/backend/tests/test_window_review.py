"""Sensitive desktop commits end the whole local turn. No real windows are used."""
from itertools import product

import pytest

from app.core.plugin_host import HostError
from app.services import computer_tools, window_input
from test_local_computer_attention import local, window, named_window, _window_call, _window_turn


CODES = ('REVIEW_SEND', 'REVIEW_DELETE', 'REVIEW_PAYMENT')


@pytest.mark.parametrize('code,action', list(product(CODES, ('key','click','press','double_click'))))
def test_pi_review_hands_back_the_window_and_blocks_every_remaining_tool(named_window, local, monkeypatch,
                                                                        code, action):
    runtime, native, *_ = local
    native.can_pointer = True
    original = runtime.host.request
    attempted = []
    if action == 'press':
        named_window.override['role'] = 'AXButton'
    else:
        named_window.override = {}

    def host(method, params=None):
        if method == 'native.action':
            attempted.append(params['command'])
            raise HostError(code)
        return original(method, params)

    monkeypatch.setattr(runtime.host, 'request', host)

    def script(results):
        if 'seen' not in results:
            options = {'view':'control','query':'Send'} if action == 'press' else {'view':'overview'}
            return [_window_call('seen', **options)]
        if 'review' not in results:
            version = results['seen']['version']
            fields = {} if action == 'press' else {'key':'enter'} if action == 'key' else {'x':20,'y':30}
            return [
                _window_call('review','computer_action',version=version,action=action,**fields),
                _window_call('retry','computer_action',version=version,action='key',key='enter'),
                _window_call('reopen','computer_request',application='Test',permissions=['observe','interact']),
                _window_call('other','history_read'),
            ]

    catalogs = []
    requests = _window_turn(monkeypatch, script, catalogs=catalogs)
    results, images = requests[-1]
    receipt = results['review']
    assert receipt['code'] == code and receipt['ok'] is False
    assert receipt['executed'] is False and receipt['verified'] is False
    assert not images and 'PRIVATE' not in str(receipt)
    assert catalogs[-1] == set()
    for key in ('retry','reopen','other'):
        assert results[key]['code'] == 'TOOL_UNAVAILABLE'
    assert len(attempted) == 1
    assert native.handed_back() and native.target is None and native.observation is None
    assert native.last_input is None and native.interrupted_input() is None
    assert not set(computer_tools.NAMES).intersection(t['function']['name'] for t in computer_tools.declarations())


@pytest.mark.parametrize('code', CODES)
def test_only_the_local_native_action_can_require_review(code):
    review = {'code':code,'ok':False,'executed':False}
    for fake in ('computer_observe','history_read','mcp_external','qq_read','computer_request'):
        guard = window_input.TurnGuard()
        guard.record(fake,{},review)
        assert not guard.finish and guard.allows('computer_action')
    guard = window_input.TurnGuard()
    guard.record('computer_action',{'action':'key','key':'enter'},review)
    assert 'player' in guard.finish and not guard.uncertain
    for tool in ('computer_action','minecraft_action','history_read','mcp_external','qq_send'):
        assert not guard.allows(tool)


def test_an_action_cannot_claim_the_player_already_approved_it(window):
    window.native.can_pointer = True
    version = window.read(view='overview')['version']
    window.project()
    for key in ('review','approved','consent','confirmation','userApproved','allowDangerous'):
        for fields in ({'action':'click','x':20,'y':25}, {'action':'double_click','x':20,'y':25},
                       {'action':'key','key':'enter'}):
            assert window.act(version,**fields,**{key:True})['code'] == 'INVALID_OBSERVATION'
    assert len(window.calls) == 1


def test_late_review_cannot_revoke_a_replacement_binding(window,local,monkeypatch):
    runtime,native,*_ = local
    original = runtime.host.request
    version = window.read(view='overview')['version']
    window.project()

    def host(method, params=None):
        if method == 'native.action':
            native.stop()
            native.start(1,12,['observe','interact'],None,None)
            raise HostError('REVIEW_DELETE')
        return original(method,params)

    monkeypatch.setattr(runtime.host,'request',host)
    receipt = window.act(version,action='click',x=20,y=25)
    assert receipt['ok'] is False and native.target is not None and not native.handed_back()
