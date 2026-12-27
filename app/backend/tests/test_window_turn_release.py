"""End-of-turn release owns only a newly created ordinary desktop binding."""
import asyncio
import base64
import io
import json
import threading

import pytest
from PIL import Image

from app.api import chat
from app.services import computer_tools, llm, turn
from app.services.run_context import current_run
from app.services.window_input import TurnGuard
from test_foreground_selection import front
from test_local_computer_attention import local, window, _window_call, _window_turn
from test_pi_window_delivery import pi_window, _answer, _command, _open, _check, OWNER, REQUEST
from test_window_first_view import unbound


NEW = {'application':'Test', 'permissions':['observe','interact'], 'view':'status', 'releaseAtEnd':True}


def call(name='computer_request', **fields):
    return json.loads(computer_tools.execute(name, fields))


def install_stop_ack(local, monkeypatch, *, result=None, callback=None):
    host=local[0].host
    original=host.request
    def request(method, params=None):
        response=original(method,params)
        if method=='native.stop':
            if callback:
                callback()
            return {'stopped':True} if result is None else result
        return response
    monkeypatch.setattr(host,'request',request)


@pytest.mark.parametrize('auto,expected', [(False,4),(True,3)])
def test_real_pi_can_finish_after_the_verified_result_without_a_release_round(pi_window,local,monkeypatch,auto,expected):
    """Real Pi and the real local HTTP transport. The provider and window are fixtures."""
    install_stop_ack(local,monkeypatch)

    def decide(step,previous):
        if step==0:
            name, fields=_open()
            return name,{**fields, **({'releaseAtEnd':True} if auto else {})}
        if step==1:
            assert previous['active'] and pi_window.stopped()==0
            assert ('releaseAtEnd' in previous) == auto
            if auto:
                assert previous['releaseAtEnd'] is True and 'releaseNotice' in previous
                assert 'bindingId' not in previous
            return _check(previous)
        if step==2:
            assert previous['verified'] and previous['checked'] and pi_window.stopped()==0
            if not auto:
                return _command('computer_release')
        elif step==3:
            assert not auto and not previous['active'] and pi_window.stopped()==1
        return '已勾选。'

    pi_window.decide=decide
    assert asyncio.run(_answer(REQUEST)) == ['已勾选。']
    assert pi_window.actions == ['set_checked']
    assert pi_window.stopped()==1 and not pi_window.control.target and not pi_window.control.stop_unconfirmed
    assert not pi_window.summaries and len(pi_window.requests)==expected
    print('turn-release',auto,'model-requests',len(pi_window.requests),'actions',len(pi_window.actions),
          'native-stops',pi_window.stopped())


@pytest.mark.parametrize('value',[1,0,None,1.0,'true','false',[],{}])
def test_release_flag_is_strict_before_discovery(unbound,value):
    result=call(**{**NEW,'releaseAtEnd':value})
    assert result['ok'] is False and result['code']=='INVALID_OBSERVATION'
    assert not unbound.calls and not unbound.native.target


def test_unmanaged_calls_cannot_acquire_a_turn_lease(unbound):
    result=call(**NEW)
    assert result['ok'] is False and not unbound.calls
    assert unbound.native.target is None


@pytest.mark.parametrize('flag',[False,None])
def test_default_and_explicit_false_retain_the_window(unbound,monkeypatch,flag):
    original=unbound.native.start
    def legacy_start(*args,**kwargs):
        assert 'release_at_end' not in kwargs
        return original(*args,**kwargs)
    monkeypatch.setattr(unbound.native,'start',legacy_start)
    def script(results):
        if not results:
            args={k:v for k,v in NEW.items() if k!='releaseAtEnd'}
            if flag is not None:args['releaseAtEnd']=flag
            return [_window_call('open','computer_request',**args)]
    requests=_window_turn(monkeypatch,script)
    result=requests[-1][0]['open']
    assert 'releaseAtEnd' not in result and 'releaseNotice' not in result
    assert unbound.native.target and 'native.stop' not in unbound.calls


def test_existing_owner_binding_is_untouched_even_if_the_model_requests_the_same_id(window,monkeypatch):
    state=window.native.status()
    def script(results):
        if not results:
            return [_window_call('adopt','computer_request',windowId=1,ownerPid=12,
                                 permissions=['observe'],view='overview',releaseAtEnd=True),
                    _window_call('release','computer_release')]
    requests=_window_turn(monkeypatch,script)
    assert requests[-1][0]['adopt']['ok'] is False
    assert requests[-1][0]['release']['code'] == 'TOOL_UNAVAILABLE'
    assert not window.calls and window.native.status()==state and not window.native.desktop_run


@pytest.mark.parametrize('mode',['success','exception','explicit','unconfirmed','failed-observation'])
def test_cleanup_is_single_and_never_turns_failure_into_confirmation(unbound,local,monkeypatch,mode):
    def stop():
        if mode=='exception':
            raise ValueError('simulated disconnected stop')
    install_stop_ack(local,monkeypatch,result={'stopped':False} if mode=='unconfirmed' else None,callback=stop)
    guard=TurnGuard(current_run.get())
    if mode=='failed-observation':
        unbound.override['data']=''
    with guard.dispatch():
        result=call(**{**NEW,'view':'overview'})
        if mode=='failed-observation':
            assert result['ok'] is False
        else:
            assert result['active'] and result['releaseAtEnd'] is True
            if mode=='explicit':
                assert call('computer_release')['active'] is False
    unbound.native.finish_turn(guard)
    unbound.native.finish_turn(guard)
    assert unbound.calls.count('native.stop')==1
    assert unbound.native.target is None
    assert unbound.native.stop_unconfirmed is (mode in {'exception','unconfirmed'})
    if unbound.native.stop_unconfirmed:
        with pytest.raises(ValueError):
            unbound.native.start(1,12,['observe'],None,None)
        assert unbound.calls.count('native.start')==1


@pytest.mark.parametrize('mismatch',['different-run','binding','generation','meeting','host','game','epoch','visit'])
def test_a_stale_finalizer_or_explicit_release_does_not_affect_another_owner(unbound,local,monkeypatch,mismatch):
    install_stop_ack(local,monkeypatch)
    runtime,native=local[:2]
    guard=TurnGuard(current_run.get())
    with guard.dispatch():
        assert call(**NEW)['active']
    if mismatch=='different-run':
        native.desktop_run='later-run'
    elif mismatch=='binding':
        native.session_id='replacement'
    elif mismatch=='generation':
        native.generation+=1
    elif mismatch=='meeting':
        runtime.owner['leaseId']='another-meeting'
    elif mismatch=='host':
        from types import SimpleNamespace
        runtime.host=SimpleNamespace(request=lambda *_:pytest.fail('touched a different host'))
    elif mismatch=='epoch':
        runtime.epoch+=1
    elif mismatch=='visit':
        native.desktop_visit=object()
    else:
        native.purpose='minecraft'
        native.game_owner='lease'
    before=native.generation
    native.interrupt_desktop(current_run.get(),expected_generation=guard.release_ticket.generation)
    native.finish_turn(guard)
    assert native.target and native.generation==before and not unbound.calls.count('native.stop')
    if mismatch not in ('meeting','game','host'):
        with guard.dispatch():
            assert call('computer_release')['ok'] is False
        assert native.target and native.generation==before


def test_late_release_of_the_same_window_cannot_stop_a_replacement_binding(unbound,local,monkeypatch):
    install_stop_ack(local,monkeypatch)
    native=unbound.native
    old=TurnGuard(current_run.get())
    with old.dispatch():
        assert call(**NEW)['active']
    native.stop()
    # The simulated host deliberately reuses its binding id.
    fresh=TurnGuard(current_run.get())
    with fresh.dispatch():
        assert call(**NEW)['active']
    generation=native.generation
    native.finish_turn(old)
    with old.dispatch():
        assert call('computer_release')['ok'] is False
    assert native.target and native.generation==generation
    native.finish_turn(fresh)
    assert not native.target and unbound.calls.count('native.stop')==2


def test_a_concurrent_interrupt_and_turn_exit_join_one_native_stop(unbound,local,monkeypatch):
    pending, held = threading.Event(), threading.Event()
    def stop():
        pending.set()
        assert held.wait(4)
    install_stop_ack(local,monkeypatch,callback=stop)
    guard=TurnGuard(current_run.get())
    with guard.dispatch():
        assert call(**NEW)['active']
    old=unbound.native.generation
    worker=threading.Thread(target=unbound.native.finish_turn,args=(guard,))
    worker.start()
    try:
        assert pending.wait(3)
        unbound.native.interrupt_desktop(current_run.get(),expected_generation=old)
        assert unbound.native.stopping and not unbound.native.target
    finally:
        held.set()
        worker.join(4)
    assert not worker.is_alive() and unbound.calls.count('native.stop')==1


def test_turn_release_waits_for_the_provider_to_receive_the_last_pixels(unbound,local,monkeypatch):
    install_stop_ack(local,monkeypatch)
    def script(results):
        if not results:
            return [_window_call('select','computer_request',**{**NEW,'view':'overview'})]
        if 'act' not in results:
            unbound.delta={'x':576,'y':64,'width':256,'height':256}
            return [_window_call('act','computer_action',version=results['select']['version'],
                                 action='click',x=210,y=125,after='changes')]
        assert results['select']['releaseAtEnd'] is True and 'releaseNotice' in results['select']
        assert results['select']['superseded'] and not results['select']['pixelsFollow']
        assert 'native.stop' not in unbound.calls and unbound.native.target
    requests=_window_turn(monkeypatch,script)
    assert requests[1][1]==[(512,384)] and requests[-1][1]==[(256,256)]
    assert requests[-1][0]['act']['executed'] and not requests[-1][0]['act']['verified']
    assert unbound.calls[-1]=='native.stop' and not unbound.native.target


@pytest.mark.parametrize('auto,expected', [(False,4),(True,3)])
def test_pi_visual_comparison_keeps_the_same_two_frames_and_one_click(pi_window,local,monkeypatch,auto,expected):
    """The provider independently verifies both synthetic frame colours before replying."""
    install_stop_ack(local,monkeypatch)
    host=local[0].host
    original=host.request
    reads=[]

    def request(method,params=None):
        result=original(method,params)
        if method!='native.observe':
            return result
        view=params['command']['view']
        reads.append(view)
        updated=view=='changes'
        buffer=io.BytesIO()
        Image.new('RGB',(128,96),'lime' if updated else 'red').save(buffer,'PNG')
        return {**result,'view':view,'version':3 if updated else 1,
                'sourceWidth':128,'sourceHeight':96,'data':base64.b64encode(buffer.getvalue()).decode(),
                **({'changed':True} if updated else {})}

    monkeypatch.setattr(host,'request',request)
    seen=[]
    def decide(previous,images):
        seen.append(len(images))
        if not previous:
            return _command('computer_request',application='Test',permissions=['observe','interact'],
                            view='overview',**({'releaseAtEnd':True} if auto else {}))
        if previous.get('active') is False:
            assert not auto and not images and pi_window.stopped()==1
            return '已变绿。'
        assert len(images)==1 and pi_window.stopped()==0
        with Image.open(io.BytesIO(base64.b64decode(images[0].split(',')[1]))) as image:
            assert image.size==(128,96)
            r,g,_=image.convert('RGB').getpixel((64,48))
        if previous['view']=='overview':
            assert r>220 and g<30
            return _command('computer_action',action='click',version=previous['version'],x=64,y=48,after='changes')
        assert g>220 and r<30 and previous['changed'] and previous['executed'] and not previous['verified']
        return '已变绿。' if auto else _command('computer_release')

    pi_window.decide_visual=decide
    assert asyncio.run(_answer(REQUEST)) == ['已变绿。']
    assert len(pi_window.requests)==expected and not pi_window.summaries
    assert seen==([0,1,1] if auto else [0,1,1,0])
    assert reads==['overview','changes'] and pi_window.actions==['click'] and pi_window.stopped()==1
    assert not pi_window.control.target and not pi_window.control.stop_unconfirmed
    print('visual-turn-release',auto,'model-requests',len(pi_window.requests),'images',sum(seen),
          'actions',len(pi_window.actions),'native-stops',pi_window.stopped())


@pytest.mark.parametrize('close_first',[True,False])
def test_interrupt_or_disconnect_during_the_final_pi_call_never_double_stops(pi_window,local,monkeypatch,close_first):
    install_stop_ack(local,monkeypatch)
    held,release=threading.Event(),threading.Event()
    def decide(step,previous):
        if step==0:
            name,args=_open()
            return name,{**args,'releaseAtEnd':True}
        if step==1:
            return _check(previous)
        assert previous['verified'] and pi_window.stopped()==0
        held.set()
        assert release.wait(15)
        return 'Late output.'

    async def interrupt():
        response=chat.chat(chat.ChatIn(**OWNER,messageId='old',text=REQUEST))
        stop=chat.InterruptIn(**OWNER,messageId='old',user=REQUEST)
        disconnect=asyncio.Event()
        async def receive():
            await disconnect.wait()
            return {'type':'http.disconnect'}
        async def send(frame):
            assert not frame.get('body')
        task=asyncio.create_task(response({'type':'http','asgi':{'spec_version':'2.4'}}, receive, send))
        try:
            assert await asyncio.to_thread(held.wait,8)
            if close_first:
                disconnect.set()
                await asyncio.wait_for(task,5)
            assert (await asyncio.to_thread(chat.interrupt,stop)).status_code==204
            disconnect.set()
            await asyncio.wait_for(task,5)
        finally:
            release.set()
            disconnect.set()
            if not task.done():
                await asyncio.wait_for(task,5)

    pi_window.decide=decide
    asyncio.run(interrupt())
    assert pi_window.stopped()==1 and pi_window.actions==['set_checked']
    assert not pi_window.control.target and not pi_window.control.stop_unconfirmed


def test_provider_error_after_a_guide_still_retires_the_window(unbound,local,monkeypatch):
    install_stop_ack(local,monkeypatch)
    host=local[0].host
    original=host.request
    order=[]
    def request(method,params=None):
        if method=='native.action':
            assert params['command']['action']=='guide'
            order.append('painted')
            return {'indicated':True,'executed':False}
        result=original(method,params)
        if method=='native.start':
            result['guideProtocol']=1
        if method=='native.stop':
            order.append('stopped')
        return result

    def provider(_config,messages,**kwargs):
        results=[json.loads(row['content']) for row in messages if row['role']=='tool']
        if not results:
            choice=_window_call('bind','computer_request',**{**NEW,'view':'overview'})
        elif len(results)==1:
            choice=_window_call('guide','computer_action',version=results[0]['version'],
                                action='guide',shape='circle',x=50,y=50)
        else:
            assert results[1]['indicated'] and not results[1]['executed']
            order.append('guide-received')
            raise llm.LlmError('synthetic error')
        yield {'type':'tool_calls','calls':[choice]}

    monkeypatch.setattr(host,'request',request)
    monkeypatch.setattr(llm,'chat_stream',provider)
    events=list(turn.run_turn('Show it.',run_id=current_run.get()))
    assert any(event['t']=='error' for event in events)
    assert order==['painted','guide-received','stopped'] and not unbound.native.target


def test_foreground_release_keeps_the_same_read_only_scope(front,local,monkeypatch):
    install_stop_ack(local,monkeypatch)
    def script(results):
        if not results:
            return [_window_call('look','computer_request',foreground=True,permissions=['observe'],
                                 view='overview',releaseAtEnd=True)]
    requests=_window_turn(monkeypatch,script)
    receipt=requests[-1][0]['look']
    assert receipt['active'] and receipt['releaseAtEnd'] and receipt['permissions']==['observe']
    assert requests[-1][1]==[(512,384)]
    assert front.window.calls.count('native.stop')==1 and not front.native.target
