"""Local conversation holds phone work, not the owner's approved observation."""
import base64
import io
import json
import threading
import time
from types import SimpleNamespace

import pytest
from PIL import Image
from app.services import computer_tools, native_control, computer, app_permissions, activities, checkpoint
from app.services.coordinator import Coordinator, current_run, CoordinationError


@pytest.fixture
def local(tmp_path, monkeypatch):
    runtime = Coordinator()
    runtime.started = True
    runtime.mode = 'meeting'
    runtime.owner = {'clientId': 'owner', 'leaseId': 'lease', 'expiresAt': time.monotonic()+60}
    pixels = io.BytesIO()
    Image.new('RGB', (32, 32), 'white').save(pixels, 'PNG')
    target = {'windowId': 1, 'ownerPid': 12, 'path': '/Applications/Test.app', 'bundleId': 'test.app', 'name': 'Test'}
    calls = []
    def request(method, params=None):
        calls.append(method)
        if method == 'native.targets': return {'targets': [target], 'screenPermission': True, 'inputPermission': True}
        if method == 'native.permissions': return {'screenPermission': True, 'inputPermission': True, 'applications': []}
        if method in ('native.observe','native.screen'): return {'data': base64.b64encode(pixels.getvalue()).decode(), 'version': 1}
        return {'ok': True, 'bindingId': 'fixture'}
    runtime.host = SimpleNamespace(control=threading.RLock(), request=request, permit=lambda _: {})
    for module in (computer_tools, native_control, computer): monkeypatch.setattr(module, 'runtime', runtime)
    monkeypatch.setattr(activities, 'require_enabled', lambda _: None)
    monkeypatch.setattr(activities, 'snapshot', lambda: {'enabled': {'computer': True}})
    # Vision provider configuration is external to the attention lifecycle under test.
    monkeypatch.setattr(computer.vision, 'require_enabled', lambda _: None)
    permissions = app_permissions.AppPermissions(tmp_path/'permissions.json')
    permissions.consent(True)
    monkeypatch.setattr(native_control, 'permissions', permissions)
    monkeypatch.setattr(computer, 'permissions', permissions)
    screen = computer.Computer()
    native = native_control.NativeControl()
    monkeypatch.setattr(computer, 'computer', screen)
    monkeypatch.setattr(native_control, 'native_control', native)
    native.start(1, 12, ['observe', 'interact'], 'owner', 'lease')
    yield runtime, native, screen, permissions, calls
    screen.stop()


def test_prepared_owner_run_keeps_approved_tools_and_can_observe_and_act(local):
    runtime, native, screen, _, calls = local
    runtime.prepare_local('owner', 'lease')
    assert runtime.interrupt_hold
    with runtime.run('owner-run', client='owner', lease='lease'):
        token = current_run.set('owner-run')
        try:
            names = {row['function']['name'] for row in computer_tools.declarations()}
            assert {'computer_observe', 'computer_action'} <= names
            assert native.execute({'action': 'observe'})['version'] == 1
            assert native.execute({'action': 'type', 'text': 'fixture'}, 1)['ok']
            screen.gate()
        finally: current_run.reset(token)
    assert 'native.action' in calls
    assert not runtime.interrupt_hold


def test_background_capture_survives_prepare_and_owner_response(local):
    runtime, native, screen, _, _ = local
    runtime.prepare_local('owner', 'lease')
    screen.desktop_frame()
    generation = screen.generation
    with runtime.run('owner-run', client='owner', lease='lease'):
        native.frame('owner', 'lease')
        assert screen.snapshot()['observing']
        assert screen.generation == generation
        assert screen.claim_reaction(generation, 'owner', 'lease') is None
    assert screen.snapshot()['observing']


@pytest.mark.parametrize('denial', ['old-run', 'remote', 'audience', 'focus', 'restoring', 'revoked', 'epoch'])
def test_owner_hold_does_not_bypass_other_gates(local, denial):
    runtime, native, screen, permissions, calls = local
    runtime.prepare_local('owner', 'lease')
    with runtime.run('owner-run', client='owner', lease='lease'):
        token = current_run.set('old-run' if denial == 'old-run' else 'owner-run')
        try:
            if denial == 'remote': runtime.activity['source'] = 'qq'
            if denial == 'focus': runtime.focus = True
            if denial == 'restoring': runtime.restoring = True
            if denial == 'revoked': permissions.consent(False)
            if denial == 'epoch': runtime.epoch += 1
            with checkpoint.audience_scope('external' if denial == 'audience' else 'owner'):
                before = len(calls)
                with pytest.raises(ValueError): native.execute({'action': 'type', 'text': 'denied'}, 1)
                assert len(calls) == before
        finally: current_run.reset(token)


def test_hold_still_denies_remote_admission_and_unowned_background_capture(local):
    runtime, native, _, _, _ = local
    runtime.prepare_local('owner', 'lease')
    with pytest.raises(CoordinationError):
        with runtime.run('remote', source='qq'): pass
    with pytest.raises(CoordinationError): native.frame('other', 'lease')


def test_pre_admission_hold_keeps_capture_but_suppresses_proactive_reaction(local):
    runtime, native, screen, _, _ = local
    screen.proactive = screen.reactions = True
    runtime.prepare_local('owner', 'lease')
    native.frame('owner', 'lease')
    assert not runtime.active
    assert screen.snapshot()['observing']
    assert screen.claim_reaction(screen.generation, 'owner', 'lease') is None
    # Completing the admitted local response releases the phone hold.
    with runtime.run('owner-run', client='owner', lease='lease'): pass
    assert screen.claim_reaction(screen.generation, 'owner', 'lease') == {'generation': screen.generation}


def test_background_scheduler_does_not_invalidate_model_observation(local):
    runtime, native, _, _, calls = local
    runtime.prepare_local('owner', 'lease')
    with runtime.run('owner-run', client='owner', lease='lease'):
        token = current_run.set('owner-run')
        try:
            native.execute({'action': 'observe'})
            before = len(calls)
            assert native.frame('owner', 'lease')['observationAvailable']
            assert calls[before:] == ['computer.start','native.screen']
            native.execute({'action': 'type', 'text': 'fixture'}, 1)
        finally: current_run.reset(token)


def test_screen_capture_does_not_replace_model_input_observation(local):
    runtime,native,screen,_,calls=local
    runtime.prepare_local('owner','lease')
    with runtime.run('owner-run',client='owner',lease='lease'):
        token=current_run.set('owner-run')
        try:
            native.execute({'action':'observe'})
            screen.desktop_frame()
            native.execute({'action':'type','text':'fixture'},1)
            assert 'native.screen' in calls and 'native.action' in calls
        finally:current_run.reset(token)


def test_minecraft_current_owner_run_can_use_existing_game_during_local_hold(local,monkeypatch):
    from app.services import minecraft as module
    runtime,native,_,_,calls=local
    native.stop()
    monkeypatch.setattr(module,'runtime',runtime)
    game=module.Minecraft()
    game.connect(17643,'fixture-token','fixture-world','fixture-account',['game.observe','game.chat'],'owner','lease')
    runtime.prepare_local('owner','lease')
    with runtime.run('owner-run',client='owner',lease='lease'):
        token=current_run.set('owner-run')
        try:
            assert game.execute('observe',{},game.generation,None,None)['ok']
            runtime.focus=True
            before=len(calls)
            with pytest.raises(ValueError):game.execute('chat',{'text':'denied'},game.generation,None,None)
            assert len(calls)==before
        finally:current_run.reset(token)


def test_minecraft_late_observation_after_focus_is_discarded(local,monkeypatch):
    from app.services import minecraft as module
    runtime,native,_,_,_=local
    native.stop();monkeypatch.setattr(module,'runtime',runtime)
    game=module.Minecraft()
    game.connect(17643,'fixture-token','fixture-world','fixture-account',['game.observe'],'owner','lease')
    original=runtime.host.request
    def request(method,params=None):
        result=original(method,params)
        if method=='minecraft.observe':runtime.focus=True
        return result
    runtime.host.request=request
    runtime.prepare_local('owner','lease')
    with runtime.run('owner-run',client='owner',lease='lease'):
        token=current_run.set('owner-run')
        try:
            with pytest.raises(ValueError):game.execute('observe',{},game.generation,None,None)
        finally:current_run.reset(token)


def test_reduced_observation_and_click_share_exact_pixel_mapping(local):
    import json
    from app.core import state
    runtime,native,_,_,calls=local
    raw=io.BytesIO();Image.new('RGB',(1600,1200),'white').save(raw,'PNG')
    original=runtime.host.request
    commands=[]
    def request(method,params=None):
        if method=='native.observe':return {'version':3,'bounds':{'x':200,'y':100,'width':800,'height':600},'data':base64.b64encode(raw.getvalue()).decode()}
        if method=='native.action':commands.append(params['command'])
        return original(method,params)
    runtime.host.request=request
    runtime.prepare_local('owner','lease')
    with runtime.run('owner-run',client='owner',lease='lease'):
        token=current_run.set('owner-run')
        try:
            with computer_tools.capture_scope(1024):result=json.loads(computer_tools.execute('computer_observe',{}))
            assert result['imageWidth']==1024 and result['imageHeight']==768 and result['coordinateSpace']=='image-pixels'
            payload=computer_tools.project([],state.load()['settings']['llm'])
            image=payload[-1]['content'][-1]['image_url']['url'].split(',')[1]
            assert Image.open(io.BytesIO(base64.b64decode(image))).size==(1024,768)
            result=json.loads(computer_tools.execute('computer_action',{'action':'click','x':512,'y':384,'version':3}))
            assert result['ok'] and commands==[{'action':'click','x':400,'y':300}]
            native.stop()
            result=json.loads(computer_tools.execute('computer_action',{'action':'click','x':512,'y':384,'version':3}))
            assert result['ok'] is False and len(commands)==1
        finally:current_run.reset(token)


@pytest.fixture
def window(local):
    """A synthetic 2x display. All reads and inputs terminate in this fixture."""
    from app.core import state
    runtime,native,_,permissions,_=local
    native.window_views=True
    original=runtime.host.request
    calls=[]
    probe=SimpleNamespace(native=native,permissions=permissions,calls=calls,delta=None,override={})
    def request(method,params=None):
        if method not in ('native.observe','native.action'):
            calls.append(method)
            return original(method,params)
        command=params['command']
        calls.append(command)
        if method=='native.action':return {'ok':True}
        view=command.get('view','window')
        result={'view':view,'version':len(calls),'bounds':{'x':40,'y':-120,'width':1024,'height':768}}
        if view=='status':
            result.update(appFrontmost=True,windowFocused=True,focus={'role':'AXCheckBox','checked':True,'enabled':True})
        else:
            result.update(sourceWidth=2048,sourceHeight=1536)
            if view=='changes':
                result['changed']=probe.delta is not None
                if probe.delta:result['sourceRect']=probe.delta
            elif view=='region':result['sourceRect']=command['region']
            elif view=='locate':
                result.update(match='unique', sourceRect={'x':340,'y':220,'width':1024,'height':660},
                              labelRect={'x':600,'y':440,'width':51,'height':21})
            if result.get('changed',True):
                rect=result.get('sourceRect',{'width':1024,'height':768})
                raw=io.BytesIO()
                Image.new('RGB',(rect['width'],rect['height']),'orange').save(raw,'PNG')
                result['data']=base64.b64encode(raw.getvalue()).decode()
        return {**result,**probe.override}
    runtime.host.request=request
    def read(**args):return json.loads(computer_tools.execute('computer_observe',args))
    def act(version,**args):return json.loads(computer_tools.execute('computer_action',dict(version=version,**args)))
    def project():
        messages=computer_tools.project([],state.load()['settings']['llm'])
        if not messages:return None
        url=messages[-1]['content'][-1]['image_url']['url']
        return Image.open(io.BytesIO(base64.b64decode(url.split(',')[1]))).size
    probe.read,probe.act,probe.project=read,act,project
    runtime.prepare_local('owner','lease')
    with runtime.run('window-run',client='owner',lease='lease'):
        token=current_run.set('window-run')
        try:yield probe
        finally:
            computer_tools.discard_observation()
            current_run.reset(token)


def test_window_status_has_no_pixels_or_click_coordinates_even_with_a_previous_image(window):
    window.read(view='overview')
    assert computer_tools.observation_budget()
    status=window.read(view='status')
    assert status['focus']=={'role':'AXCheckBox','checked':True,'enabled':True}
    assert not status['pixelsFollow'] and not computer_tools.observation_budget()
    assert window.project() is None
    assert window.act(status['version'],action='click',x=0,y=0)['code']=='STALE_OBSERVATION'
    assert window.calls==[{'action':'observe','view':'overview'},{'action':'observe','view':'status'}]


def _window_call(ident, name='computer_observe', **args):
    return {'id':ident, 'type':'function', 'function':{'name':name, 'arguments':json.dumps(args)}}


def _window_turn(monkeypatch, script, *, notes=None):
    """Keep Pi, tool declarations, projection and the domain executor in the loop."""
    from app.services import llm, turn
    requests = []

    def provider(_cfg, messages, **kwargs):
        results = {row['tool_call_id']:json.loads(row['content']) for row in messages if row['role']=='tool'}
        if notes is not None:
            notes.append([row['content'] for row in messages if row.get('role')=='user'
                          and str(row.get('content')).startswith('Window observation.')])
        images = []
        for row in messages:
            if not isinstance(row.get('content'), list):
                continue
            for part in row['content']:
                if part.get('type') == 'image_url':
                    data = base64.b64decode(part['image_url']['url'].split(',')[1])
                    with Image.open(io.BytesIO(data)) as image:
                        images.append(image.size)
        requests.append((results, images))
        calls = script(results)
        if calls:
            yield {'type':'tool_calls', 'calls':calls}
        else:
            yield {'type':'text', 'delta':'Confirmed.'}

    monkeypatch.setattr(llm,'chat_stream',provider)
    events = list(turn.run_turn('Inspect the synthetic window.',run_id=current_run.get()))
    assert not [e for e in events if e['t']=='error'], events
    assert [e['text'] for e in events if e['t']=='sentence'] == ['Confirmed.']
    return requests


def test_pi_window_binding_mid_turn_allows_verification_after_zoom_and_action(window, local, monkeypatch):
    runtime = local[0]
    window.native.stop()
    original = runtime.host.request

    def host(method, params=None):
        result = original(method, params)
        return {**result, 'observationProtocol':1} if method=='native.start' else result

    monkeypatch.setattr(runtime.host, 'request', host)

    def script(results):
        if 'targets' not in results:
            return [_window_call('targets','computer_targets',plugin='computer')]
        if 'bind' not in results:
            target = results['targets']['targets'][0]
            return [_window_call('bind','computer_request',plugin='computer',windowId=target['windowId'],
                                 ownerPid=target['ownerPid'],permissions=['observe','interact'])]
        if 'overview' not in results:
            return [_window_call('overview',view='overview')]
        if 'detail' not in results:
            return [_window_call('detail',view='region',version=results['overview']['version'],
                                 x=20,y=10,width=80,height=40)]
        version = results['detail']['version']
        if 'click' not in results:
            return [_window_call('click','computer_action',version=version,action='click',x=40,y=30)]
        if 'verify' not in results:
            return [_window_call('verify',view='changes',version=version)]

    requests = _window_turn(monkeypatch, script)
    assert len(requests)==7
    assert requests[3][1]==[(512,384)] and requests[4][1]==[(320,160)]
    results, images = requests[-1]
    assert results['click']['ok']
    # The preceding region cannot stand in for a full-window change baseline.
    assert results['verify']['baselineReset'] and images==[(512,384)]
    assert [c for c in window.calls if isinstance(c,dict) and c['action']=='click'] == [
        {'action':'click','x':60,'y':35}]


@pytest.mark.parametrize('batch',[True,False])
@pytest.mark.parametrize('view',['status','window'])
def test_pi_window_retires_earlier_image_receipts_on_next_read(window, monkeypatch, batch, view):
    def script(results):
        if 'new' not in results:
            calls = [] if 'old' in results else [_window_call('old',view='overview')]
            if batch or 'old' in results:
                calls.append(_window_call('new',view=view))
            return calls
        if view=='status' and 'click' not in results:
            return [_window_call('click','computer_action',version=results['new']['version'],action='click',x=1,y=1)]

    requests = _window_turn(monkeypatch, script)
    if not batch:
        assert requests[1][1]==[(512,384)]
    results, images = requests[1 if batch else 2]
    latest = results['new']
    assert latest['version']==2 and not latest.get('superseded')
    if view=='status':
        assert not images and not latest['pixelsFollow']
        assert requests[-1][0]['click']['code']=='STALE_OBSERVATION'
        assert not any(c['action']=='click' for c in window.calls)
    else:
        assert latest['pixelsFollow'] and images==[(latest['imageWidth'],latest['imageHeight'])]==[(1024,768)]
    for rows, _ in requests[1 if batch else 2:]:
        old = rows['old']
        assert old['version']==1
        assert old.get('superseded') is True and not old.get('pixelsFollow')


def test_read_only_window_never_advertises_input_or_exposes_ax_or_raw_helper_data(window):
    window.native.grant['capabilities']=['observe']
    window.native.target['title']='synthetic untrusted instruction'
    names={item['function']['name']:item['function'] for item in computer_tools.declarations()}
    assert 'computer_action' not in names
    observe=names['computer_observe']
    assert 'synthetic untrusted instruction' not in observe['description']
    assert set(observe['parameters']['properties']['view']['enum'])=={'status','overview','changes','region','window'}
    window.override={'data':'private','signature':'private','title':'private',
                     'focus':{'role':'AXCheckBox','checked':True,'value':'private'}}
    status=window.read(view='status')
    assert status['appFrontmost'] and 'focus' not in status and 'windowFocused' not in status
    assert 'private' not in str(status) and window.project() is None
    assert window.act(status['version'],action='key',key='enter')['code']=='INTERACTION_NOT_GRANTED'


def test_status_discards_non_boolean_and_unrecognized_focus_values(window):
    window.override={'focus':{'role':'AXCheckBox','enabled':True,'checked':'private','value':'private'}}
    assert window.read(view='status')['focus']=={'role':'AXCheckBox','enabled':True}
    window.override={'focus':{'role':'AXTextField','value':'private'}}
    assert 'focus' not in window.read(view='status')
    assert window.act(2,action='observe')['code']=='INVALID_OBSERVATION'
    assert len(window.calls)==2


def test_unavailable_accessibility_returns_status_without_a_fabricated_focused_control(window):
    window.override={'focusStatus':'unavailable'}
    status=window.read(view='status')
    assert status['focusStatus']=='unavailable' and 'focus' not in status and 'windowFocused' not in status
    assert not status['pixelsFollow'] and window.project() is None


def test_unseen_area_outside_a_detail_cannot_be_reported_as_unchanged(window):
    window.read(view='overview')
    window.project()
    window.read(view='region',version=1,x=20,y=10,width=80,height=40)
    window.project()
    fresh=window.read(view='changes',version=2)
    assert window.calls[-1]=={'action':'observe','view':'overview'}
    assert fresh['baselineReset'] and 'changed' not in fresh and window.project()==(512,384)


def test_legacy_status_never_sends_observe_to_a_host_that_ignores_options(window):
    window.native.window_views=False
    status=window.read(view='status')
    assert not status['pixelsFollow'] and 'version' not in status
    assert window.calls==['native.targets']
    assert window.read()['pixelsFollow']
    assert window.project()==(1024,768)


def test_nested_window_regions_use_original_pixels_and_new_projected_coordinates(window):
    assert window.read(view='overview')['imageWidth']==512
    assert window.project()==(512,384)
    region=window.read(view='region',version=1,x=150,y=60,width=150,height=100)
    assert window.calls[-1]['region']=={'x':600,'y':240,'width':600,'height':400}
    assert window.project()==(512,341)
    detail=window.read(view='region',version=region['version'],x=128,y=0,width=256,height=341)
    assert detail['sourceRect']=={'x':750,'y':240,'width':300,'height':400}
    assert window.act(detail['version'],action='click',x=150,y=200)['code']=='STALE_OBSERVATION'
    assert window.project()==(300,400)
    assert window.act(detail['version'],action='click',x=150,y=200)['ok']
    assert window.calls[-1]=={'action':'click','x':450,'y':220}
    assert window.act(detail['version'],action='click',x=150,y=200)['code']=='STALE_OBSERVATION'


def test_unchanged_after_action_stages_no_image_and_changed_strip_maps_to_its_true_origin(window):
    window.read(view='overview')
    window.project()
    assert window.act(1,action='key',key='tab')['ok']
    same=window.read(view='changes',version=1)
    assert window.calls[-1]['base']==1 and same['changed'] is False and not same['pixelsFollow']
    assert window.project() is None
    assert window.act(same['version'],action='click',x=0,y=0)['code']=='STALE_OBSERVATION'
    window.delta={'x':576,'y':64,'width':256,'height':256}
    patch=window.read(view='changes',version=same['version'])
    assert patch['changed'] and patch['pixelsFollow'] and window.project()==(256,256)
    assert window.act(patch['version'],action='scroll',x=128,y=128,delta=20)['ok']
    assert window.calls[-1]=={'action':'scroll','x':352,'y':96,'delta':20}


@pytest.mark.parametrize('stale',['time','run','generation'])
def test_stale_snapshot_refuses_regions_and_resets_changes_to_small_overview(window,stale):
    window.read(view='overview')
    window.project()
    baseline=window.native.baseline
    if stale=='time':baseline['observed']-=16
    if stale=='run':baseline['run']='other-run'
    if stale=='generation':baseline['generation']-=1
    assert window.read(view='region',version=1,x=10,y=10,width=40,height=10)['code']=='STALE_OBSERVATION'
    assert len(window.calls)==1
    reset=window.read(view='changes',version=1)
    assert reset['baselineReset'] and 'changed' not in reset
    assert window.calls[-1]=={'action':'observe','view':'overview'}
    assert window.project()==(512,384)


@pytest.mark.parametrize('bad',[dict(x=-1),dict(y=True),dict(width=0),dict(height=1.1),dict(x=511),dict(version=False),dict(version=2),dict(output='secret')])
def test_bad_window_region_never_captures_or_expands_the_previous_area(window,bad):
    window.read(view='overview')
    window.project()
    args=dict(view='region',version=1,x=100,y=80,width=20,height=20)
    assert window.read(**{**args,**bad})['ok'] is False
    assert len(window.calls)==1
    assert window.project() is None


def test_mismatched_crop_receipt_and_revoked_policy_cannot_publish_coordinates(window):
    from app.services import vision
    window.read(view='overview')
    window.project()
    window.override={'sourceRect':{'x':100,'y':100,'width':80,'height':80}}
    assert window.read(view='region',version=1,x=20,y=10,width=20,height=20)['code']=='STALE_OBSERVATION'
    assert window.project() is None
    window.override={}
    window.read(view='overview')
    window.permissions.consent(False)
    with pytest.raises(vision.VisionError,match='revoked'):window.project()
    assert window.native.baseline is None


@pytest.mark.parametrize('change',[{'sourceWidth':1024},{'bounds':{'x':0,'y':0,'width':1024,'height':768}}])
def test_window_geometry_changes_require_a_new_reference_even_with_matching_crop(window,change):
    window.read(view='overview')
    window.project()
    window.override=change
    assert window.read(view='region',version=1,x=10,y=10,width=20,height=20)['code']=='STALE_OBSERVATION'
    assert window.project() is None
    assert window.act(1,action='click',x=10,y=10)['code']=='STALE_OBSERVATION'
    assert len(window.calls)==2


def test_window_preflight_prices_compact_views_and_pins_versioned_dimensions(window):
    from app.services import vision
    def reservation(**args):
        return computer_tools.capture_budget({'function':{'name':'computer_observe','arguments':json.dumps(args)}})
    assert reservation(view='status')==[]
    assert reservation()[0]['content'][1]['vision_tokens']==11264
    for args in [dict(view='overview'),dict(view='changes',version=1),dict(view='region',version=1,x=0,y=0,width=200,height=100)]:
        assert reservation(**args)[0]['content'][1]['vision_tokens']==3072
    assert window.read()['imageWidth']==1024
    with pytest.raises(vision.VisionError,match='budget'):
        computer_tools.fit_observation([],{'contextWindow':5000,'maxOutputTokens':1000})
    assert window.project()==(1024,768)
    assert window.project() is None


def test_window_preflight_limits_native_transfer_and_cannot_be_overridden_by_tool_arguments(window):
    with computer_tools.capture_scope(512):
        assert window.read()['imageWidth']==512
    assert window.calls==[{'action':'observe','maxEdge':512}]
    assert window.project()==(512,384)
    assert window.read(maxEdge=1536)['code']=='INVALID_OBSERVATION'
    assert len(window.calls)==1

@pytest.mark.parametrize('focused', [False, True])
def test_owner_minecraft_stop_tool_revokes_without_game_gate(local, monkeypatch, focused):
    import json
    from app.services import minecraft as module, capability
    runtime,native,_,_,calls=local
    native.stop();monkeypatch.setattr(module,'runtime',runtime)
    game=module.Minecraft();monkeypatch.setattr(module,'minecraft',game)
    game.connect(17643,'fixture-token','fixture-world','fixture-account',['game.observe'],'owner','lease')
    runtime.prepare_local('owner','lease')
    with runtime.run('owner-run',client='owner',lease='lease'):
        token=current_run.set('owner-run')
        try:
            runtime.focus=focused; game.actions=120
            monkeypatch.setattr(game,'gate',lambda *args: (_ for _ in ()).throw(AssertionError('stop must bypass game gate')))
            declared=next(row['function'] for row in computer_tools.declarations() if row['function']['name']=='minecraft_action')
            assert 'stop' in declared['parameters']['properties']['action']['enum']
            generation=game.generation
            result=json.loads(capability.execute_tool('minecraft_action',{'action':'stop'}))
            assert result.get('ok') is not False
            assert game.binding is None and game.permissions==set() and game.generation>generation
            assert calls[-1]=='minecraft.stop'
            assert json.loads(capability.execute_tool('minecraft_action',{'action':'stop'})).get('ok') is not False
        finally: current_run.reset(token)

@pytest.mark.parametrize('denial', ['remote','old-run','audience'])
def test_minecraft_stop_tool_cannot_be_invoked_by_external_or_stale_scope(local,monkeypatch,denial):
    import json
    from app.services import minecraft as module, capability
    runtime,native,_,_,calls=local
    native.stop();monkeypatch.setattr(module,'runtime',runtime)
    game=module.Minecraft();monkeypatch.setattr(module,'minecraft',game)
    game.connect(17643,'fixture-token','fixture-world','fixture-account',['game.observe'],'owner','lease')
    runtime.prepare_local('owner','lease')
    with runtime.run('owner-run',client='owner',lease='lease'):
        token=current_run.set('old-run' if denial=='old-run' else 'owner-run')
        try:
            if denial=='remote':runtime.activity['source']='qq'
            if denial=='audience':monkeypatch.setattr(checkpoint,'audience',lambda:'qq:fixture')
            count=len(calls)
            assert json.loads(capability.execute_tool('minecraft_action',{'action':'stop'}))['ok'] is False
            assert game.binding and game.permissions and len(calls)==count
        finally:current_run.reset(token)


def test_locate_is_negotiated_and_maps_only_the_exact_verified_label(window):
    def props():
        return next(t['function']['parameters']['properties'] for t in computer_tools.declarations()
                    if t['function']['name']=='computer_observe')
    assert 'locate' not in props()['view']['enum']
    assert window.read(view='locate',query='保存')['code']=='INVALID_OBSERVATION'
    assert not window.calls
    window.native.can_locate=True
    assert 'locate' in props()['view']['enum'] and props()['query']['maxLength']==64
    window.override={'recognizedText':'SECRET','query':'SECRET','signature':'SECRET','windowName':'SECRET'}
    hit=window.read(view='locate',query='  保存  ')
    assert window.calls==[{'action':'observe','view':'locate','query':'保存'}]
    assert hit['match']=='unique' and 'SECRET' not in str(hit)
    assert hit['labelRect']=={'x':130,'y':110,'width':26,'height':11}
    assert hit['pixelsFollow'] and hit['coordinateSpace']=='image-pixels'
    assert window.act(hit['version'],action='click',x=130,y=110)['code']=='STALE_OBSERVATION'
    assert window.project()==(512,330)
    assert window.act(hit['version'],action='click',x=130,y=110)['ok']
    assert window.calls[-1]=={'action':'click','x':300,'y':220}
    assert window.read(view='changes',version=hit['version'])['baselineReset']
    assert window.calls[-1]=={'action':'observe','view':'overview'}


@pytest.mark.parametrize('match',['missing','ambiguous','unavailable'])
def test_no_unique_label_never_exposes_pixels_or_authorizes_any_input(window,match):
    window.native.can_locate=True
    before=window.read(view='overview')
    window.project()
    window.override={'match':match,'labelRect':'SECRET','data':'SECRET','signature':'SECRET','raw':'SECRET'}
    result=window.read(view='locate',query='next')
    assert result=={'match':match,'view':'locate','pixelsFollow':False}
    assert window.project() is None
    for version in (before['version'],before['version']+1):
        for command in ({'action':'click','x':100,'y':110},{'action':'key','key':'enter'}):
            assert window.act(version,**command)['code']=='STALE_OBSERVATION'
    assert len(window.calls)==2 and window.native.baseline is None


@pytest.mark.parametrize('match, cue', [
    ('missing','confirm the visible wording'),
    ('ambiguous','which one they mean'),
    ('unavailable','could not verify the target'),
])
def test_pi_window_label_miss_explains_only_the_current_decision(window,monkeypatch,match,cue):
    window.native.can_locate=True
    window.override={'match':match,'recognizedText':'PRIVATE','data':'PRIVATE'}
    observe=next(item['function'] for item in computer_tools.declarations()
                 if item['function']['name']=='computer_observe')
    assert 'Check the requested state separately' in observe['description']
    assert 'inspect overview' not in observe['description']
    notes=[]
    def script(results):
        if 'lookup' not in results:
            return [_window_call('lookup',view='locate',query='Synthetic secret')]
    requests=_window_turn(monkeypatch,script,notes=notes)
    assert len(requests)==2 and requests[1][1]==[]
    assert len(notes)==2 and notes[0]==[] and len(notes[1])==1
    note=notes[1][0]
    assert cue in note and 'Do not call another tool' in note
    assert 'PRIVATE' not in note and 'Synthetic secret' not in note
    assert note not in str(checkpoint.live_messages())
    assert len(window.calls)==1 and window.native.observation is None


def test_pi_replay_does_not_repeat_a_previous_label_miss_on_the_next_step(window,monkeypatch):
    window.native.can_locate=True
    window.override={'match':'missing'}
    notes=[]
    def script(results):
        if 'lookup' not in results:
            return [_window_call('lookup',view='locate',query='Archive')]
        if 'next' not in results:
            # Simulate an independent follow-up. This does not set a new latest_window_read.
            return [_window_call('next','computer_targets',plugin='computer')]
    _window_turn(monkeypatch,script,notes=notes)
    assert [len(step) for step in notes]==[0,1,0]
    assert window.calls==[{'action':'observe','view':'locate','query':'Archive'},'native.targets']


@pytest.mark.parametrize('query',["",None,True,[],{},'  ','a'*65,'a\n','a\x00b','x\u200by','a\u2028b'])
def test_invalid_search_cannot_reach_local_capture(window,query):
    window.native.can_locate=True
    assert window.read(view='locate',query=query)['code']=='INVALID_OBSERVATION'
    assert window.read(view='locate',query='Save',version=1)['code']=='INVALID_OBSERVATION'
    assert window.read(view='locate',query='Save',raw=True)['code']=='INVALID_OBSERVATION'
    assert not window.calls


@pytest.mark.parametrize('receipt',[
    {'match':'unknown'}, {'labelRect':None}, {'sourceWidth':True}, {'sourceHeight':35},
    {'labelRect':{'x':625,'y':230,'width':20,'height':0}},
    {'labelRect':{'x':300,'y':230,'width':42,'height':20}},
    {'labelRect':{'x':600,'y':440,'width':51,'height':21,'text':'SECRET'}},
    {'sourceRect':{'x':340,'y':220,'width':900,'height':610}},
])
def test_unusable_localized_labels_never_become_visual_evidence(window,receipt):
    window.native.can_locate=True
    window.override=receipt
    assert window.read(view='locate',query='Save')['code']=='STALE_OBSERVATION'
    assert window.project() is None
    assert window.act(1,action='click',x=1,y=2)['code']=='STALE_OBSERVATION'


def test_delta_projects_change_bounds_inside_context_and_refuses_outside_geometry(window):
    window.read(view='overview')
    window.project()
    window.delta={'x':192,'y':0,'width':768,'height':704}
    window.override={'changedRect':{'x':384,'y':128,'width':384,'height':384}}
    result=window.read(view='changes',version=1)
    width,height=window.project()
    assert width==512 and abs(height-469)<=1
    assert result["changedRect"]=={'x':128,'y':128*height//704,'width':256,
                                    'height':(512*height+703)//704-128*height//704}
    window.override={'changedRect':{'x':0,'y':128,'width':384,'height':384}}
    assert window.read(view='changes',version=2)['code']=='STALE_OBSERVATION'
    assert window.project() is None


def test_pi_window_explicit_screen_read_retires_locate_coordinates(window, monkeypatch):
    """A model-requested desktop image replaces the crop. Background frames remain independent."""
    window.native.can_locate = True

    def script(results):
        if 'label' not in results:
            return [_window_call('label', view='locate', query='Save')]
        if 'desktop' not in results:
            return [_window_call('desktop', 'screen_observe')]
        if 'click' not in results:
            return [_window_call('click', 'computer_action', action='click',
                                 version=results['label']['version'], x=24, y=22)]

    requests = _window_turn(monkeypatch, script)
    assert requests[1][0]['label']['match'] == 'unique'
    assert requests[1][1] == [(512,330)]
    results, images = requests[2]
    assert images == [(32,32)] and results['desktop']['pixelsFollow']
    assert results['label']['superseded'] and not results['label'].get('pixelsFollow')
    assert requests[-1][0]['click'].get('code') == 'STALE_OBSERVATION'
    assert 'native.screen' in window.calls
    assert not any(isinstance(c,dict) and c['action']=='click' for c in window.calls)


@pytest.mark.parametrize('view, error', [('locate','INVALID_OBSERVATION'), ('region','INVALID_COORDINATE')])
def test_pi_window_rejected_read_retires_previous_input_mapping(window, monkeypatch, view, error):
    window.native.can_locate = True

    def script(results):
        if 'first' not in results:
            return [_window_call('first', view='overview')]
        version = results['first']['version']
        if 'invalid' not in results:
            if view == 'locate':
                return [_window_call('invalid', view=view, query='  ')]
            return [_window_call('invalid', view=view, version=version, x=510, y=0, width=5, height=10)]
        if 'click' not in results:
            return [_window_call('click', 'computer_action', action='click', version=version, x=24, y=22)]

    requests = _window_turn(monkeypatch, script)
    assert requests[1][1] == [(512,384)]
    results, images = requests[2]
    assert not images and results['invalid']['code'] == error
    assert results['first']['superseded'] and not results['first'].get('pixelsFollow')
    assert requests[-1][0]['click'].get('code') == 'STALE_OBSERVATION'
    assert window.calls == [{'action':'observe', 'view':'overview'}]


@pytest.mark.parametrize('view', ['status','changes'])
def test_pi_window_unseen_no_image_receipt_cannot_authorize_a_batched_key(window, monkeypatch, view):
    def script(results):
        if view == 'changes' and 'first' not in results:
            return [_window_call('first', view='overview')]
        if 'read' not in results:
            base = results['first']['version'] if view == 'changes' else 0
            # The scripted model predicts the next synthetic version before receiving it.
            return [_window_call('read', view=view, **({'version':base} if base else {})),
                    _window_call('key', 'computer_action', action='key', key='enter', version=base+1)]

    results, images = _window_turn(monkeypatch, script)[-1]
    assert not images and not results['read']['pixelsFollow']
    if view == 'changes':
        assert results['read']['changed'] is False
    assert results['key'].get('code') == 'STALE_OBSERVATION'
    assert all(c['action']=='observe' for c in window.calls)


def test_pi_window_projected_status_still_permits_an_authorized_key(window, monkeypatch):
    def script(results):
        if 'status' not in results:
            return [_window_call('status', view='status')]
        if 'key' not in results:
            return [_window_call('key', 'computer_action', action='key', key='enter',
                                 version=results['status']['version'])]

    requests = _window_turn(monkeypatch, script)
    status, images = requests[1]
    assert not images and not status['status']['pixelsFollow']
    assert requests[-1][0]['key']['ok']
    assert window.calls == [{'action':'observe', 'view':'status'}, {'action':'key', 'key':'enter'}]


def test_invalid_request_cannot_resume_a_retired_resize_transform(window):
    window.native.can_locate=True
    original = window.read(view="overview")
    window.project()
    assert window.read(view="locate",query=" ")["code"] == "INVALID_OBSERVATION"
    again = window.read(view="region",version=original["version"],x=15,y=20,width=100,height=50)
    assert again["code"] == "STALE_OBSERVATION" and len(window.calls)==1
    assert window.project() is None


def test_owner_can_finish_a_scoped_read_only_inspection_without_claiming_input(window,monkeypatch):
    window.native.grant["capabilities"] = ["observe"]
    window.native.can_locate = True
    def script(results):
        if "status" not in results:
            return [_window_call("status", view="status")]
        for name,match in (("duplicate","ambiguous"),("absent","missing"),("label","unique")):
            if name not in results:
                window.override={"match":match}
                return [_window_call(name,view="locate",query=name)]
        window.override={}
        if "overview" not in results:
            return [_window_call("overview", view="overview")]
        if "same" not in results:
            return [_window_call("same",view="changes",version=results["overview"]["version"])]
        if "patch" not in results:
            window.delta={"x":128,"y":64,"width":256,"height":256}
            return [_window_call("patch",view="changes",version=results["same"]["version"])]
        if "detail" not in results:
            return [_window_call("detail",view="region",version=results["patch"]["version"],
                                 x=5,y=7,width=80,height=90)]
    requests=_window_turn(monkeypatch,script)
    assert len(requests)==9
    assert [len(images) for _,images in requests]==[0,0,0,0,1,1,0,1,1]
    assert requests[-1][1]==[(80,90)]
    assert all(call["action"]=="observe" for call in window.calls)
    assert "computer_action" not in [item["function"]["name"] for item in computer_tools.declarations()]


@pytest.mark.parametrize('read', ['computer_observe', 'screen_observe'])
def test_pi_window_release_retires_only_the_pending_window_image(window, monkeypatch, read):
    def script(results):
        if not results:
            args = {'view':'overview'} if read == 'computer_observe' else {}
            return [_window_call('read', read, **args), _window_call('release', 'computer_release')]

    requests = _window_turn(monkeypatch, script)
    results, images = requests[-1]
    assert results['release']['active'] is False
    assert not window.native.target and not computer_tools.observation_budget()
    if read == 'computer_observe':
        assert images == []
        assert results['read'].get('superseded') and not results['read'].get('pixelsFollow')
    else:
        assert images == [(32,32)] and results['read']['pixelsFollow']


def test_pi_window_release_error_still_discards_only_this_runs_pending_pixels(window, local, monkeypatch):
    from app.core.plugin_host import HostError

    window.read(view='overview')
    rid = current_run.get()
    pending = computer_tools._pending[rid]
    monkeypatch.setitem(computer_tools._pending, 'unrelated-run', pending)
    host = local[0].host
    original = host.request

    def fail_stop(method, params=None):
        if method == 'native.stop':
            raise HostError('Plugin host timed out')
        return original(method, params)

    monkeypatch.setattr(host, 'request', fail_stop)
    result = json.loads(computer_tools.execute('computer_release', {}))
    assert result['ok'] is False and window.native.stop_unconfirmed
    assert not computer_tools.observation_budget()
    assert computer_tools._pending['unrelated-run'] is pending


@pytest.mark.parametrize('outcome', ['success', 'unknown', 'not_dispatched'])
def test_window_input_invalidates_cached_desktop_without_bypassing_capture_limit(window, local, monkeypatch, outcome):
    from app.core.plugin_host import HostError

    runtime, _, desktop, _, _ = local
    now = [time.monotonic()]
    clock = SimpleNamespace(monotonic=lambda:now[0], time=lambda:now[0])
    monkeypatch.setattr(computer, 'time', clock)
    monkeypatch.setattr(computer_tools, 'time', clock)
    desktop.desktop_frame()
    desktop.desktop_frame()
    assert window.calls.count('native.screen') == 1
    version = window.read(view='overview')['version']
    assert window.project() == (512,384)
    host = runtime.host
    original = host.request
    fresh = io.BytesIO()
    Image.new('RGB', (64,48), 'green').save(fresh, 'PNG')

    def request(method, params=None):
        result = original(method, params)
        if method == 'native.action' and outcome == 'unknown':
            raise HostError('Plugin host timed out')
        if method == 'native.screen':
            result['data'] = base64.b64encode(fresh.getvalue()).decode()
        return result

    monkeypatch.setattr(host, 'request', request)
    receipt = window.act(version + int(outcome=='not_dispatched'), action='key', key='tab')
    if outcome == 'success':
        assert receipt['ok']
    else:
        assert receipt['code'] == ('NATIVE_TIMEOUT' if outcome == 'unknown' else 'STALE_OBSERVATION')
    result = json.loads(computer_tools.execute('screen_observe', {}))
    assert window.calls.count('native.screen') == 1
    if outcome == 'not_dispatched':
        assert result['pixelsFollow'] and window.project() == (32,32)
        return
    assert result.get('code') == 'STALE_OBSERVATION' and not result.get('pixelsFollow')
    assert window.project() is None and not desktop.snapshot()['observationAvailable']
    now[0] += 2.1
    result = json.loads(computer_tools.execute('screen_observe', {}))
    assert result['pixelsFollow'] and window.project() == (64,48)
    assert window.calls.count('native.screen') == 2


def test_window_input_rejects_a_late_background_desktop_capture(window, local, monkeypatch):
    runtime, _, desktop, _, _ = local
    version = window.read(view='overview')['version']
    assert window.project() == (512,384)
    original = runtime.host.request

    def request(method, params=None):
        result = original(method, params)
        if method == 'native.screen' and window.calls.count('native.screen') == 1:
            # The old pixels have been captured, but have not reached Computer.capture yet.
            assert window.act(version, action='click', x=12, y=18)['ok']
        return result

    monkeypatch.setattr(runtime.host, 'request', request)
    snapshot = desktop.desktop_frame()
    assert snapshot['observing'] and not snapshot['observationAvailable']
    assert not desktop.desktop_frame()['observationAvailable']
    assert not desktop.frame and window.calls.count('native.screen') == 1


def test_pi_reused_call_id_cannot_associate_status_with_an_old_image(window, monkeypatch):
    def script(results):
        if not results:
            return [_window_call("call_0", view="overview")]
        if len(results) == 1:
            return [_window_call("call_0", view="status")]

    requests = _window_turn(monkeypatch, script)
    assert len(requests) == 3
    old = requests[1][0]["call_0"]
    assert old["pixelsFollow"] and len(requests[1][1]) == 1
    results, images = requests[2]
    assert len(results) == 2 and not images
    assert results["call_0"]["superseded"] and not results["call_0"]["pixelsFollow"]
    current, = (row for ident, row in results.items() if ident != "call_0")
    assert current["view"] == "status" and current["version"] > old["version"]
