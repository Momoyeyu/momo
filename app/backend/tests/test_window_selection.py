"""Private selection receipts and one-step edits, with a synthetic owner and window."""
import itertools

import pytest

from app.core.plugin_host import HostError
from app.services import computer_tools, window_input
from app.services.run_context import current_run
from test_local_computer_attention import local, window, _window_call, _window_turn


MODES = ('all','start','end','extend_start','extend_end','collapse_start','collapse_end')


@pytest.fixture
def editor(window, local, monkeypatch):
    runtime, native, *_ = local
    original = runtime.host.request
    native.can_select = True
    window.unavailable = False
    window.fail = None
    window.noop = False

    def request(method, params=None):
        if method == 'native.action':
            command = params['command']
            window.calls.append(command)
            if window.fail:
                raise HostError(window.fail)
            if command['action'] == 'select_text':
                return {'executed':not window.noop, 'verified':True,
                        'selected':not window.noop and command['mode'] in ('all','extend_start','extend_end'),
                        'editorStamp':'PRIVATE','length':47,'text':'PRIVATE'}
            return {'executed':True}
        result = original(method,params)
        if method == 'native.observe' and params['command'].get('view') == 'status':
            result.pop('focus',None)
            result.update(selectable=not window.unavailable, editorStamp='PRIVATE',text='PRIVATE')
        return result

    monkeypatch.setattr(runtime.host,'request',request)
    return window


def props():
    return next((t['function']['parameters']['properties'] for t in computer_tools.declarations()
                 if t['function']['name']=='computer_action'),{})


@pytest.mark.parametrize('allowed,protocol',list(itertools.product((True,False),(1,0,True,None,2,'1'))))
def test_selection_protocol_is_typed_and_limited_to_a_visual_owner(window,local,monkeypatch,allowed,protocol):
    runtime,native,*_ = local
    original = runtime.host.request

    def host(method,params=None):
        result=original(method,params)
        if method=='native.start':
            result.update(observationProtocol=1,controlProtocol=1,textSelectionProtocol=protocol)
        return result

    monkeypatch.setattr(runtime.host,'request',host)
    native.stop()
    native.start(1,12,['observe','interact'] if allowed else ['observe'],None,None)
    want=allowed and type(protocol) is int and protocol==1
    fields=props()
    assert native.can_select is want
    assert ('select_text' in fields.get('action',{}).get('enum',[])) is want
    if want:
        assert set(fields['mode']['enum'])==set(MODES)
    else:
        assert 'mode' not in fields
    native.text_only=True
    assert 'mode' not in props() and 'select_text' not in props().get('action',{}).get('enum',[])
    native.stop()
    assert not native.can_select


@pytest.mark.parametrize('mode,noop',list(itertools.product(MODES,(False,True))))
def test_real_pi_requires_a_published_recheck_before_replacing_an_editor(editor,monkeypatch,mode,noop):
    editor.noop=noop
    def script(results):
        if not results:
            return [_window_call('inspect',view='status')]
        if 'chosen' not in results:
            return [_window_call('chosen','computer_action',action='select_text',mode=mode,
                                 version=results['inspect']['version'])]
        if 'insert' not in results:
            version=results['chosen']['version']
            assert set(props()) == {'action','version','mode','text'}
            assert props()['action']['enum'] == ['select_text','type']
            return [_window_call('insert','computer_action',action='type',text='明日 é 🌿',version=version),
                    _window_call('reselect','computer_action',action='select_text',mode='all',version=version),
                    _window_call('replay','computer_action',action='type',text='duplicate',version=version)]

    requests = _window_turn(monkeypatch,script)
    results, images = requests[-1]
    assert not images and not any(pictures for _,pictures in requests)
    assert results['inspect']['selectable'] is True
    assert results['chosen']['verified'] is True and results['chosen']['executed'] is not noop
    assert results['chosen']['selected'] is (not noop and mode in ('all','extend_start','extend_end'))
    assert results['chosen']['version'] != results['inspect']['version']
    assert results['insert']['executed'] is True and not results['insert']['verified']
    for key in ('reselect','replay'):
        assert results[key]['code']=='TOOL_UNAVAILABLE'
    assert 'PRIVATE' not in str(results)
    assert [c['action'] for c in editor.calls if isinstance(c,dict)] == ['observe','select_text','observe','type']
    assert editor.native.target is None


def test_a_pending_editor_cannot_be_used_for_shortcuts_captures_or_another_turn(editor):
    seen=editor.read(view='status')
    editor.native.publish_status(seen['version'])
    selection=editor.act(seen['version'], action='select_text', mode='all')
    editor.native.publish_status(selection['version'])
    for command in [{'action':'key','key':'enter'}, {'action':'key','key':'delete'},
                    {'action':'click','x':21,'y':12}, {'action':'type','text':'bad','after':'changes'}]:
        assert editor.act(selection['version'],**command)['ok'] is False
    editor.native.finish_selection('another-run')
    assert editor.native.target and len(editor.calls)==3
    editor.native.finish_selection(current_run.get())
    assert editor.native.target is None and editor.native.selection_run is None
    assert editor.act(selection['version'],action='type',text='stale')['ok'] is False


def test_first_view_selects_only_a_visual_status_and_never_discloses_text(editor,local,monkeypatch):
    import json
    runtime, native, *_ = local
    native.stop()
    original = runtime.host.request

    def host(method, params=None):
        result = original(method, params)
        if method == 'native.start':
            assert params['textSelection'] is True
            result.update(observationProtocol=1,textSelectionProtocol=1)
        return result

    monkeypatch.setattr(runtime.host,'request',host)
    response=json.loads(computer_tools.execute('computer_request',dict(
        application='Test',permissions=['observe','interact'],view='status')))
    assert response['selectable'] is True and response['pixelsFollow'] is False
    assert 'PRIVATE' not in str(response)
    assert editor.act(response['version'],action='select_text',mode='all')['ok'] is False
    native.publish_status(response['version'])
    assert editor.act(response['version'],action='select_text',mode='all')['verified'] is True


def test_unseen_selection_result_does_not_permit_a_guessed_input(editor,monkeypatch):
    def script(results):
        if not results:
            return [_window_call('read',view='status')]
        if 'choose' not in results:
            return [_window_call('choose','computer_action',action='select_text',mode='all',version=1),
                    _window_call('guess','computer_action',action='type',text='bad',version=3)]
    results = _window_turn(monkeypatch,script)[-1][0]
    assert results['choose']['verified'] is True and results['guess']['ok'] is False
    assert all(c['action']!='type' for c in editor.calls if isinstance(c,dict))


def test_selection_rejects_a_stale_control_and_every_mixed_operation(editor):
    old=editor.read(view='overview')['version']
    editor.project()
    assert editor.act(old,action='select_text',mode='all')['ok'] is False
    seen=editor.read(view='status')
    version=seen['version']
    assert editor.act(version,action='select_text',mode='all')['ok'] is False
    editor.native.publish_status(version)
    for mode in [True,3,None,{},[], 'left','select_all','replace','custom','previous','next','copy']:
        assert editor.act(version,action='select_text',mode=mode)['code']=='INVALID_OBSERVATION'
    for key in ['range','text','checked','x','y','key','modifiers','after','width','path','replaceSelection','inputProof']:
        assert editor.act(version,action='select_text',mode='all',**{key:'status'})['code']=='INVALID_OBSERVATION'
    editor.native.observation['observed']-=16
    assert editor.act(version,action='select_text',mode='all')['ok'] is False
    assert all(c['action']=='observe' for c in editor.calls)


@pytest.mark.parametrize('failure',['SELECTION_UNCONFIRMED','FOCUS_CHANGED','USER_TAKEOVER','unavailable','recheck'])
def test_uncertain_editor_stops_the_whole_batch(editor,monkeypatch,failure):
    if failure=='unavailable':
        editor.unavailable=True
    elif failure!='recheck':
        editor.fail=failure

    def script(results):
        if not results:
            return [_window_call('read',view='status')]
        if 'choose' not in results:
            if failure=='recheck':
                editor.unavailable=True
            return [_window_call('choose','computer_action',action='select_text',mode='all',
                                 version=results['read']['version']),
                    _window_call('retry','computer_observe',view='status'),
                    _window_call('type','computer_action',action='type',text='unsafe',version=3)]

    results = _window_turn(monkeypatch,script)[-1][0]
    assert results['choose']['ok'] is False
    assert results['retry']['code']==results['type']['code']=='TOOL_UNAVAILABLE'
    assert not [c for c in editor.calls if isinstance(c,dict) and c['action']=='type']


def test_selection_receipt_is_closed_and_never_accepts_an_uncertain_write():
    for mode in ('start','end','collapse_start','collapse_end'):
        with pytest.raises(ValueError):
            window_input.control_receipt({'action':'select_text','mode':mode},
                                         {'verified':True,'executed':True,'selected':True})
    command={'action':'select_text','mode':'all'}
    for verified,executed,selected in itertools.product((True,False,1,None),(True,False,1,None),(True,False,1,None)):
        row={'verified':verified,'executed':executed,'selected':selected}
        if verified is True and type(executed) is type(selected) is bool:
            assert window_input.control_receipt(command,{**row,'private':'hidden'})==row
        else:
            with pytest.raises(ValueError):
                window_input.control_receipt(command,row)


def test_offloaded_selection_receipt_cannot_authorize_a_guessed_replacement(editor, monkeypatch):
    from app.services import llm, turn

    prepare = turn.RequestBudget.prepare
    paged = []
    seen = []

    def budget(self, tools, **kwargs):
        if not paged and editor.native.pending_readback():
            paged.append(True)
            return 180, False
        return prepare(self, tools, **kwargs)

    def provider(_cfg, messages, tools, **kwargs):
        rows = {row["tool_call_id"]:row["content"] for row in messages if row["role"] == "tool"}
        seen.append(rows)
        if not rows:
            call = _window_call("read", view="status")
        elif "choose" not in rows:
            call = _window_call("choose", "computer_action", action="select_text", mode="all", version=1)
        elif "guess" not in rows and "computer_action" in {t["function"]["name"] for t in tools}:
            call = _window_call("guess", "computer_action", action="type", text="unsafe", version=3)
        else:
            yield {"type":"text", "delta":"Please check."}
            return
        yield {"type":"tool_calls", "calls":[call]}

    monkeypatch.setattr(turn.RequestBudget, "prepare", budget)
    monkeypatch.setattr(llm, "chat_stream", provider)
    events = list(turn.run_turn("Use the selected field.", run_id=current_run.get()))
    assert not [e for e in events if e["t"] == "error"], events
    assert paged and seen[2]["choose"].startswith("entryId=")
    assert "TOOL_UNAVAILABLE" in seen[-1]["guess"]
    assert not any(cmd.get("action") == "type" for cmd in editor.calls if isinstance(cmd, dict))
    assert editor.native.last_input.outcome == "unconfirmed"
    assert editor.native.target is None
