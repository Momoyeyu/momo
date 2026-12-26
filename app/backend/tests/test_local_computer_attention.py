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


def _window_turn(monkeypatch, script, *, notes=None, catalogs=None):
    """Keep Pi, tool declarations, projection and the domain executor in the loop."""
    from app.services import llm, turn
    requests = []

    def provider(_cfg, messages, **kwargs):
        results = {row['tool_call_id']:json.loads(row['content']) for row in messages if row['role']=='tool'}
        if catalogs is not None:
            catalogs.append({tool['function']['name'] for tool in kwargs['tools']})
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


@pytest.mark.parametrize('after', ['status', 'changes'])
def test_pi_input_can_return_fresh_evidence_in_one_model_step(window, monkeypatch, after):
    window.delta = {'x': 128, 'y': 256, 'width': 384, 'height': 256}

    def script(results):
        if 'overview' not in results:
            return [_window_call('overview', view='overview')]
        if 'act' not in results:
            return [_window_call('act', 'computer_action', version=results['overview']['version'],
                                 action='click', x=200, y=100, after=after)]
        if 'second' not in results:
            return [_window_call('second', 'computer_action', version=results['act']['version'],
                                 **(dict(action='key', key='tab') if after == 'status'
                                    else dict(action='click', x=64, y=32)))]

    requests = _window_turn(monkeypatch, script)
    assert len(requests) == 4  # two actions plus the initial request and final response
    results, images = requests[2]
    assert results['overview']['superseded']
    receipt = results['act']
    assert receipt['executed'] is True and receipt['verified'] is False
    assert receipt['view'] == after and receipt['version'] == 3
    assert window.calls[1] == {'action': 'click', 'x': 400, 'y': 200}
    if after == 'status':
        assert not images and receipt['focus']['checked']
        assert window.calls[-1] == {'action': 'key', 'key': 'tab'}
    else:
        assert receipt['baseVersion'] == 1 and images == [(384, 256)]
        assert window.calls[2] == {'action': 'observe', 'view': 'changes', 'base': 1}
        assert window.calls[-1] == {'action': 'click', 'x': 96, 'y': 144}


def test_pi_input_readback_cannot_authorize_a_guessed_version_in_the_same_batch(window, monkeypatch):
    def script(results):
        if 'read' not in results:
            return [_window_call('read', view='overview')]
        if 'act' not in results:
            return [_window_call('act', 'computer_action', version=1, action='key', key='tab', after='status'),
                    _window_call('premature', 'computer_action', version=3, action='key', key='enter', after='status')]

    results, images = _window_turn(monkeypatch, script)[-1]
    assert not images and results['act']['executed']
    assert results['premature']['code'] == 'STALE_OBSERVATION'
    assert [c['action'] for c in window.calls] == ['observe', 'key', 'observe']


@pytest.mark.parametrize('failure', ['transport', 'corrupt', 'revoke'])
def test_input_readback_failure_never_replays_an_effect_or_publishes_a_version(window, local, failure):
    host = local[0].host
    window.read(view='overview')
    window.project()
    original = host.request

    def request(method, params=None):
        result = original(method, params)
        if method == 'native.observe':
            if failure == 'transport':
                raise RuntimeError('/private/path')
            if failure == 'revoke':
                window.native.stop()
            return {**result, 'changed': True, 'data': 'corrupt!'}
        return result

    host.request = request
    receipt = window.act(1, action='click', x=8, y=8, after='changes')
    assert receipt['executed'] and not receipt['verified'] and receipt['readback'] == 'unavailable'
    assert 'version' not in receipt and 'private' not in str(receipt)
    assert not computer_tools.observation_budget()
    assert not window.native.observation
    assert not window.act(1, action='click', x=8, y=8).get('executed')
    assert sum(isinstance(cmd, dict) and cmd['action'] == 'click' for cmd in window.calls) == 1


def test_input_readback_is_bounded_reserved_before_input_and_preserves_effect_receipt(window):
    def budget(view):
        return computer_tools.capture_budget(_window_call('act', 'computer_action', action='key',
                                                         key='enter', version=1, after=view))
    assert not budget('status')
    assert budget('changes')[0]['content'][1]['vision_tokens'] == 3072
    for after in ('region', 'window', '', None, [], 'screen'):
        assert window.act(1, action='key', key='enter', after=after)['code'] == 'INVALID_OBSERVATION'
    window.native.window_views = False
    assert window.act(1, action='key', key='enter', after='status')['code'] == 'INVALID_OBSERVATION'
    assert not window.calls


def test_pi_later_observation_retires_readback_pixels_but_not_effect(window, monkeypatch):
    window.delta = {'x': 30, 'y': 40, 'width': 240, 'height': 110}

    def script(results):
        if 'read' not in results:
            return [_window_call('read', view='overview')]
        if 'act' not in results:
            return [_window_call('act', 'computer_action', version=1, action='key', key='tab', after='changes'),
                    _window_call('new', view='status')]

    results, images = _window_turn(monkeypatch, script)[-1]
    assert not images and results['new']['view'] == 'status'
    assert results['act']['superseded'] and results['act']['executed']
    assert results['act']['verified'] is False and results['act']['pixelsFollow'] is False


@pytest.fixture
def named_window(window, local):
    window.native.can_control = True
    window.override = {'match': 'unique', 'enabled': True, 'role': 'AXCheckBox', 'checked': False,
                       'query': 'PRIVATE', 'title': 'PRIVATE', 'controlToken': 'PRIVATE', 'data': 'PRIVATE'}
    host = local[0].host
    original = host.request
    window.reply = {'executed': True, 'verified': True, 'checked': True, 'title': 'PRIVATE'}

    def respond(method, params=None):
        result = original(method, params)
        if method == 'native.action':
            return dict(window.reply)
        return result

    host.request = respond
    return window


def test_pi_control_round_trip_no_pixels_or_second_lookup(named_window, monkeypatch):
    def script(results):
        if 'lookup' not in results:
            return [_window_call('lookup', view='control', query='  显示网格  ')]
        if 'set' not in results:
            return [_window_call('set', 'computer_action', action='set_checked', checked=True,
                                 version=results['lookup']['version'])]

    requests = _window_turn(monkeypatch, script)
    assert len(requests) == 3 and all(not images for _, images in requests)
    assert 'PRIVATE' not in str(requests)
    assert requests[-1][0]['lookup'] == {'view': 'control', 'match': 'unique', 'version': 1,
                                         'enabled': True, 'role': 'AXCheckBox', 'checked': False,
                                         'pixelsFollow': False}
    assert requests[-1][0]['set'] == {'executed': True, 'verified': True, 'checked': True}
    assert named_window.calls == [{'action': 'observe', 'view': 'control', 'query': '显示网格'},
                                  {'action': 'set_checked', 'checked': True}]
    assert not computer_tools.capture_budget(_window_call('a', view='control', query='显示网格'))


def test_control_protocol_not_exposed_on_legacy_read_only_or_nonlocal_runs(window):
    def props():
        return {t['function']['name']: t['function']['parameters']['properties']
                for t in computer_tools.declarations()}

    for protocol, grant in [(False, ['observe', 'interact']), (True, ['observe'])]:
        window.native.can_control = protocol
        window.native.grant['capabilities'] = grant
        assert 'control' not in props()['computer_observe']['view']['enum']
        assert 'set_checked' not in str(props())
        assert window.read(view='control', query='Save')['code'] == 'INVALID_OBSERVATION'
    assert not window.calls
    assert not computer_tools.declarations('qq')
    assert not computer_tools.declarations('virtual')


@pytest.mark.parametrize('override', [
    {'match': 'ambiguous'}, {'match': 'missing'}, {'match': 'unavailable'}, {'enabled': False},
    {'match': 'maybe'}, {'role': 'AXTextArea'}, {'checked': 1}, {'enabled': 'yes'}, {'version': True},
])
def test_absent_or_invalid_control_never_becomes_an_input_reference(named_window, override):
    named_window.override.update(override)
    result = named_window.read(view='control', query='Save')
    assert 'version' not in result and not result.get('pixelsFollow') and 'PRIVATE' not in str(result)
    named_window.native.publish_status(1)
    assert not named_window.act(1, action='set_checked', checked=True).get('executed')
    assert not named_window.act(1, action='key', key='enter').get('executed')
    assert len(named_window.calls) == 1


def test_pi_only_an_observed_control_authorizes_its_own_action(named_window, monkeypatch):
    named_window.override.update(role='AXButton')
    def script(results):
        if 'lookup' not in results:
            return [_window_call('lookup', view='control', query='Search'),
                    _window_call('guess', 'computer_action', action='press', version=1)]
        if 'press' not in results:
            return [_window_call('press', 'computer_action', action='press', version=1)]
        if 'replay' not in results:
            return [_window_call('replay', 'computer_action', action='press', version=1)]
    results, images = _window_turn(monkeypatch, script)[-1]
    assert not images and 'PRIVATE' not in str(results)
    assert results['guess']['code'] == results['replay']['code'] == 'STALE_OBSERVATION'
    assert results['press'] == {'executed': True, 'verified': False}
    assert [cmd['action'] for cmd in named_window.calls] == ['observe', 'press']


@pytest.mark.parametrize('action', [
    {'action': 'press'}, {'action': 'key', 'key': 'enter'}, {'action': 'focus'},
    {'action': 'set_checked', 'checked': 1}, {'action': 'set_checked', 'checked': False, 'after': 'changes'},
    {'action': 'set_checked', 'checked': False, 'query': 'another'},
    {'action': 'set_checked', 'checked': False, 'controlToken': 'forged'},
    {'action': 'type', 'text': 'test'}, {'action': 'click', 'x': 1, 'y': 2},
])
def test_control_action_cannot_be_reinterpreted(named_window, action):
    named_window.read(view='control', query='Save')
    named_window.native.publish_status(1)
    assert not named_window.act(1, **action).get('executed')
    assert len(named_window.calls) == 1


@pytest.mark.parametrize('reply, expected', [
    ({'executed': True, 'verified': True, 'checked': False}, False),
    ({'executed': True, 'verified': True, 'checked': 1}, False),
    ({'executed': True, 'verified': True}, False),
    ({'executed': False, 'verified': True, 'checked': True}, True),
])
def test_control_requires_a_real_readback_and_allows_already_set(named_window, reply, expected):
    named_window.read(view='control', query='Show grid')
    named_window.native.publish_status(1)
    named_window.reply = reply
    receipt = named_window.act(1, action='set_checked', checked=True)
    assert receipt['verified'] is expected
    assert receipt['executed'] is reply['executed']
    assert len(named_window.calls) == 2


@pytest.mark.parametrize('code', ['USER_TAKEOVER', 'FOCUS_CHANGED'])
def test_operator_handoff_retires_the_whole_turn_and_does_not_rebind(window, local, code):
    from app.core.plugin_host import HostError
    host = local[0].host
    original = host.request
    def handoff(method, params=None):
        result = original(method, params)
        if method == 'native.action':
            raise HostError(code)
        return result

    host.request = handoff
    window.read(view='status')
    window.native.publish_status(1)
    receipt = window.act(1, action='key', key='enter')
    assert receipt['code'] == code and 'not retry' in receipt['error']
    assert not window.native.target and window.native.handed_back()
    assert window.calls[-1] == 'native.stop'
    before = list(window.calls)
    assert not {d['function']['name'] for d in computer_tools.declarations()} & {
        'screen_observe', 'computer_targets', 'computer_request', 'computer_action', 'computer_observe'}
    assert not json.loads(computer_tools.execute('computer_request', {
        'windowId': 1, 'ownerPid': 12, 'permissions': ['observe', 'interact']})).get('active')
    assert window.calls == before and not window.native.handed_back('next-run')


def test_interrupt_before_first_sentence_stops_exactly_one_inflight_input(window, local, monkeypatch):
    from app.api import chat
    from app.services import delivery_ledger
    from app.core import db
    runtime, native = local[:2]
    monkeypatch.setattr(chat, 'runtime', runtime)
    monkeypatch.setattr(chat.onboarding, 'interrupt', lambda *a, **kw: checkpoint.generation())
    runtime.schema()
    row = runtime.enqueue('meeting', 'owner', 'message-a', 'fill field')
    with db.tx() as conn:
        conn.execute("UPDATE inbox SET run_id=? WHERE id=?", ('window-run', row['id']))
    assert delivery_ledger.local_run('owner', 'message-a') == 'window-run'
    assert not delivery_ledger.local_run('another-owner', 'message-a')
    sent, release = threading.Event(), threading.Event()
    original = runtime.host.request
    outcomes = []

    def recording(method, params=None):
        result = original(method, params)
        if method == 'native.action':
            sent.set()
            assert release.wait(4), 'interrupt waited behind the operation lock'
        if method == 'native.stop':
            release.set()
        return result

    runtime.host.request = recording
    window.read(view='status')
    native.publish_status(1)

    def run():
        token = current_run.set('window-run')
        try:
            outcomes.append(window.act(1, action='type', text='fixture', after='status'))
        finally:
            current_run.reset(token)

    worker = threading.Thread(target=run)
    worker.start()
    try:
        assert sent.wait(2)
        request = dict(user='fill field', clientId='owner', leaseId='lease',
                       messageId='message-a', generation=checkpoint.generation())
        for mismatch in [dict(messageId='message-b'), dict(runId='older'), dict(generation=request['generation']+1)]:
            assert chat.interrupt(chat.InterruptIn(**{**request, **mismatch})).status_code == 204
            assert not release.is_set() and native.target
        assert chat.interrupt(chat.InterruptIn(**request)).status_code == 204
        assert release.is_set()
    finally:
        release.set()
        worker.join(2)
    assert not worker.is_alive() and not native.status()['active']
    assert outcomes[0]['ok'] is False
    assert window.calls == [{'action': 'observe', 'view': 'status'}, {'action': 'type', 'text': 'fixture'}, 'native.stop']


def test_pi_ambiguous_control_pauses_even_already_batched_window_calls(named_window, monkeypatch):
    named_window.override['match'] = 'ambiguous'
    catalogs = []

    def script(results):
        if 'lookup' not in results:
            return [_window_call('lookup', view='control', query='Save'),
                    _window_call('more', view='overview')]

    results, images = _window_turn(monkeypatch, script, catalogs=catalogs)[-1]
    assert 'Ask the player' in results['lookup']['notice']
    assert results['more']['code'] == 'TOOL_UNAVAILABLE'
    assert not images and len(named_window.calls) == 1
    assert 'computer_action' in catalogs[0]
    assert not {'computer_action', 'computer_observe', 'screen_observe', 'computer_request'} & catalogs[-1]
    assert not catalogs[-1]  # ask the player before doing anything else


def test_pi_uncertain_checkbox_uses_final_local_readback_without_retry(named_window, monkeypatch):
    named_window.reply = {'executed': True, 'verified': False, 'checked': False}
    catalogs = []

    def script(results):
        if 'read' not in results:
            return [_window_call('read', view='control', query='Grid')]
        if 'change' not in results:
            return [_window_call('change', 'computer_action', version=1, action='set_checked', checked=True),
                    _window_call('retry', 'computer_action', version=3, action='set_checked', checked=True)]

    results, _ = _window_turn(monkeypatch, script, catalogs=catalogs)[-1]
    assert results['retry']['code'] == 'TOOL_UNAVAILABLE'
    assert results['change']['checked'] is False and not results['change']['verified']
    assert [r['action'] for r in named_window.calls] == ['observe', 'set_checked']
    assert not catalogs[-1]


def test_without_model_vision_only_local_control_queries_and_scoped_operations_survive(local, monkeypatch):
    from app.services import vision
    runtime, native, _, permissions, _ = local
    native.stop()
    original = runtime.host.request
    trace = []
    def endpoint(method, params=None):
        if method == 'native.start':
            return {'bindingId': 'local', 'observationProtocol': 1, 'controlProtocol': 1, 'locateProtocol': 1}
        if method in ('native.observe', 'native.action'):
            trace.append(params['command'])
            if method == 'native.observe':
                return {'view': 'control', 'match': 'unique', 'role': 'AXCheckBox',
                        'enabled': True, 'checked': False, 'version': 8}
            return {'executed': True, 'verified': True, 'checked': True}
        return original(method, params)
    def unavailable(*args):
        raise vision.VisionError('vision.disabled')
    monkeypatch.setattr(vision, 'require_enabled', unavailable)
    runtime.host.request = endpoint
    native.start(1, 12, ['observe','interact'], 'owner', 'lease')
    runtime.prepare_local('owner', 'lease')
    with runtime.run('window-text', client='owner', lease='lease'):
        token = current_run.set('window-text')
        try:
            props = {t['function']['name']: t['function']['parameters']['properties']
                     for t in computer_tools.declarations()}
            assert props['computer_observe']['view']['enum'] == ['status','control']
            assert props['computer_action']['action']['enum'] == ['focus','press','set_checked']
            assert 'after' not in props['computer_action'] and 'screen_observe' not in props
            for view in ('overview', 'window', 'locate', 'changes', 'region'):
                with pytest.raises(vision.VisionError):
                    native.execute({'action': 'observe', 'view': view})
            with pytest.raises(vision.VisionError):
                native.execute({'action': 'key', 'key': 'tab'}, 8)
            assert not trace
            read = json.loads(computer_tools.execute('computer_observe', {'view': 'control','query': 'Show grid'}))
            assert read['version'] == 8 and not read['pixelsFollow']
            native.publish_status(8)
            for after in ('changes', 'status'):
                assert not json.loads(computer_tools.execute('computer_action', {
                    'action':'press', 'version':8, 'after':after})).get('executed')
            result = json.loads(computer_tools.execute('computer_action', {
                'action':'set_checked', 'checked':True, 'version':8}))
            assert result == {'executed':True, 'verified':True, 'checked':True}
            assert trace == [{'action':'observe','view':'control','query':'Show grid'},
                             {'action':'set_checked','checked':True}]
            permissions.consent(False)
            with pytest.raises(ValueError):
                native.execute({'action':'observe','view':'control','query':'Grid'}, for_projection=True)
        finally:
            current_run.reset(token)
    native.stop()
    assert not native.text_only


def test_window_list_for_model_excludes_helper_state_and_filesystem_paths(window, local):
    host = local[0].host
    original = host.request
    def inventory(method, params=None):
        result = original(method, params)
        if method == 'native.targets':
            result.update(secret='PRIVATE')
            result['targets'][0].update(path='/PRIVATE.app', title='Title\n  line', controlToken='PRIVATE')
        return result
    host.request = inventory
    reply = json.loads(computer_tools.execute('computer_targets', {'plugin':'computer'}))
    assert 'PRIVATE' not in str(reply)
    assert reply['targets'] == [{'windowId':1, 'ownerPid':12, 'name':'Test', 'title':'Title line'}]


def test_visit_change_cancels_inflight_desktop_without_a_new_activation(window, local, monkeypatch):
    runtime, native, camera, _, _ = local
    monkeypatch.setattr(app_permissions, 'native_desktop', lambda: True)
    called, stopped = threading.Event(), threading.Event()
    original = runtime.host.request
    def host(method, params=None):
        result = original(method, params)
        if method == 'native.action':
            called.set()
            assert stopped.wait(2)
        if method == 'native.stop':
            stopped.set()
        return result
    runtime.host.request = host
    window.read(view='status')
    native.publish_status(1)
    outcomes = []
    def write():
        token = current_run.set('window-run')
        try:
            outcomes.append(window.act(1, action='type', text='test', after='changes'))
        finally:
            current_run.reset(token)
    thread = threading.Thread(target=write)
    thread.start()
    try:
        assert called.wait(2)
        assert not camera.set_presence('owner','lease','pet',5,False)['observation']
        assert stopped.is_set()
        assert not camera.set_presence('owner','lease','pet',3,True)['observation']
    finally:
        stopped.set()
        thread.join(2)
    assert outcomes and outcomes[0]['ok'] is False
    assert not native.target and not computer_tools.declarations()
    assert window.calls[-1] == 'native.stop'


def test_point_indicates_without_effect_and_blocks_same_batch_press(named_window, monkeypatch):
    named_window.native.can_point = True
    named_window.override['role'] = 'AXButton'
    named_window.reply = {'indicated': True, 'executed': False}

    def script(results):
        if 'read' not in results:
            return [_window_call('read', view='control', query='Grid')]
        if 'point' not in results:
            version = results['read']['version']
            return [_window_call('point', 'computer_action', action='point', version=version),
                    _window_call('press', 'computer_action', action='press', version=version)]

    requests = _window_turn(monkeypatch, script)
    results = requests[-1][0]
    assert results['point'] == {'indicated': True, 'executed': False, 'verified': False}
    assert results['press']['code'] == 'TOOL_UNAVAILABLE'
    assert all(not images for _, images in requests)
    assert named_window.calls == [{'action': 'observe', 'view': 'control', 'query': 'Grid'},
                                  {'action': 'point'}]


def test_point_rejected_when_can_point_not_negotiated(named_window):
    version = named_window.read(view='control', query='Save')['version']
    named_window.native.publish_status(version)
    assert named_window.act(version, action='point')['code'] == 'INVALID_OBSERVATION'
    assert named_window.calls == [{'action': 'observe', 'view': 'control', 'query': 'Save'}]


@pytest.mark.parametrize('extra', [
    {'x': 1}, {'y': 2}, {'x': 1, 'y': 2}, {'query': 'Save'},
    {'after': 'status'}, {'after': 'changes'},
])
def test_point_rejects_mixed_fields(named_window, extra):
    named_window.native.can_point = True
    version = named_window.read(view='control', query='Save')['version']
    named_window.native.publish_status(version)
    assert named_window.act(version, action='point', **extra)['code'] == 'INVALID_OBSERVATION'
    assert named_window.calls == [{'action': 'observe', 'view': 'control', 'query': 'Save'}]

@pytest.mark.parametrize("protocol", ["2.3", "2.4"])
def test_stream_disconnect_stops_native_input_without_waiting_for_caption_or_http_interrupt(
        local, monkeypatch, protocol):
    """A cancel over the Electron pipe must be enough, even before sentence one."""
    import asyncio
    from app.api import chat
    from app.services import delivery_ledger

    runtime, native, _, _, calls = local
    monkeypatch.setattr(chat, "runtime", runtime)
    runtime.schema()
    sent = threading.Event()
    released = threading.Event()
    outcomes = []
    original = runtime.host.request

    def host(method, params=None):
        result = original(method, params)
        if method == "native.action":
            sent.set()
            released.wait(3)
        if method == "native.stop":
            released.set()
        return result

    def run(*args, validate_event, **kwargs):
        native.execute({"action": "observe"})
        try:
            native.execute({"action": "type", "text": "synthetic"}, 1)
        except ValueError:
            outcomes.append("revoked")
        if chat.turn._event_revoked(validate_event):
            outcomes.append("stopped")
            return
        outcomes.append("continued")
        yield {"t": "sentence", "generation": checkpoint.generation(), "text": "late"}

    runtime.host.request = host
    monkeypatch.setattr(chat.turn, "run_turn", run)
    before = checkpoint.generation()
    response = chat.chat(chat.ChatIn(text="write", messageId="test-stream", clientId="owner", leaseId="lease"))
    admitted = delivery_ledger.local_run("owner", "test-stream")
    packets = []

    async def exercise():
        async def send(packet):
            packets.append(packet)

        async def receive():
            assert await asyncio.to_thread(sent.wait, 2)
            return {"type": "http.disconnect"}

        await response({"type": "http", "asgi": {"spec_version": protocol}}, receive, send)

    asyncio.run(exercise())
    assert outcomes == ["revoked", "stopped"]
    assert calls.count("native.action") == calls.count("native.stop") == 1
    assert not any(packet.get("body") for packet in packets)
    assert delivery_ledger.incoming_for_run(admitted)["status"] == "interrupted"
    assert runtime.active is None and not runtime.interrupt_hold and not runtime.presentation
    assert checkpoint.generation() == before  # Only the separate display receipt mutates history.


def test_failed_guide_never_confirms_or_allows_a_demonstration_click():
    from app.services.window_input import TurnGuard
    guard = TurnGuard()
    guard.record("computer_action", {"action": "point"}, {"ok": False, "code": "STALE_OBSERVATION"})
    assert not guard.allows("computer_action")
    assert "could not be confirmed" in guard.finish
    assert "guide was shown" not in guard.finish

@pytest.mark.parametrize("reason", ["FOCUSED_WINDOW_UNAVAILABLE", "REVOKED", "INVALID_PERMIT"])
def test_interrupted_typing_cannot_restart_from_a_new_version_in_the_same_turn(window, local, monkeypatch, reason):
    from app.core.plugin_host import HostError
    host = local[0].host
    original = host.request
    dispatched = []

    def limited(method, params=None):
        if method == "native.action":
            dispatched.append(params["command"]["action"])
            raise HostError(reason)
        return original(method, params)

    def script(results):
        if "read" not in results:
            return [_window_call("read", view="status")]
        if "type" not in results:
            return [_window_call("type", "computer_action", action="type",
                                 text="hello, こんにちは", version=results["read"]["version"]),
                    _window_call("again", view="status")]

    host.request = limited
    catalogs = []
    results = _window_turn(monkeypatch, script, catalogs=catalogs)[-1][0]
    assert dispatched == ["type"]
    assert results["type"]["code"] == reason
    assert results["again"]["code"] == "TOOL_UNAVAILABLE"
    assert not catalogs[-1]

@pytest.mark.parametrize("selection", [{"application": "Test"}, {"windowId": 1, "ownerPid": 12}])
def test_pi_can_bind_and_locate_a_control_before_the_first_action(window, local, monkeypatch, selection):
    runtime, native = local[:2]
    native.stop()
    window.calls.clear()
    original = runtime.host.request
    window.override = {"match": "unique", "enabled": True, "role": "AXCheckBox", "checked": False,
                       "private": "SECRET", "controlToken": "SECRET", "data": "SECRET"}

    def host(method, params=None):
        result = original(method, params)
        if method == "native.start":
            result.update(observationProtocol=1, controlProtocol=1)
        if method == "native.action":
            return {"executed": True, "checked": True, "verified": True}
        return result

    runtime.host.request = host

    def script(results):
        if "find" not in results:
            return [_window_call("find", "computer_request", **selection, permissions=["observe", "interact"],
                                 control="  显示网格 ")]
        if "set" not in results:
            assert results["find"]["role"] == "AXCheckBox"
            assert results["find"]["checked"] is False
            return [_window_call("set", "computer_action", version=results["find"]["version"],
                                 action="set_checked", checked=True)]

    requests = _window_turn(monkeypatch, script)
    assert len(requests) == 3 and requests[-1][0]["set"]["verified"] is True
    assert all(not images for _, images in requests)
    assert "SECRET" not in str(requests) and "/Applications" not in str(requests)
    assert window.calls == ["native.targets", "native.start", {"action": "observe", "view": "control", "query": "显示网格"},
                            {"action": "set_checked", "checked": True}]


@pytest.mark.parametrize("extra", [
    {"application": "Test", "ownerPid": 12},
    {"application": "Test", "windowId": 1},
    {"application": "Test", "action": "press"},
    {"application": "Test", "control": ""},
    {"application": "Test", "control": "A\nB"},
    {"application": "Test", "control": "Show grid", "permissions": ["observe"]},
    {"application": "Test", "control": True},
    {"application": "Test", "permissions": ["interact"]},
    {"application": "Test", "plugin": "not-a-plugin"},
    {"application": "  "}, {"application": True}, {"application": "x"*129},
    {"windowId": 1}, {"windowId": 1, "ownerPid": False},
])
def test_invalid_combined_window_request_has_no_effect(window, extra):
    window.native.stop()
    window.calls.clear()
    result = json.loads(computer_tools.execute("computer_request", {"permissions": ["observe","interact"], **extra}))
    assert result.get("ok") is False
    assert not window.calls and not window.native.target


@pytest.mark.parametrize("name, count, outcome", [("Test", 2, "ambiguous"), ("Test", 0, "missing"),
                                                   ("Te", 1, "missing"), ("SECRET", 1, "missing")])
def test_named_window_requires_exact_unique_allowed_application(window, local, monkeypatch, name, count, outcome):
    window.native.stop()
    window.calls.clear()
    host = local[0].host
    original = host.request

    def duplicates(method, params=None):
        result = original(method, params)
        if method == "native.targets":
            result["targets"] = [dict(result["targets"][0], windowId=1+i, title="SECRET") for i in range(count)]
        return result

    host.request = duplicates

    def script(results):
        if "find" not in results:
            return [_window_call("find", "computer_request", application=name, permissions=["observe","interact"],
                                 control="Apply")]

    requests = _window_turn(monkeypatch, script)
    result = requests[-1][0]["find"]
    assert result["match"] == outcome and result["active"] is False
    assert "SECRET" not in str(result) and "version" not in result
    assert not window.native.target and window.calls == ["native.targets"]


def test_combined_lookup_never_allows_a_same_batch_click(named_window, monkeypatch):
    def script(results):
        if "find" not in results:
            return [_window_call("find", "computer_request", windowId=1, ownerPid=12,
                                 permissions=["observe", "interact"], control="显示网格"),
                    _window_call("blind", "computer_action", action="set_checked", checked=True, version=2)]

    requests = _window_turn(monkeypatch, script)
    assert requests[-1][0]["blind"]["code"] in ("STALE_OBSERVATION", "TOOL_UNAVAILABLE")
    assert not any(isinstance(row, dict) and row.get("action") == "set_checked" for row in named_window.calls)

@pytest.mark.parametrize("block", ["application", "scope", "visit", "interact"])
def test_direct_window_search_respects_each_access_boundary(window, local, block, monkeypatch):
    runtime, native, desktop, permissions, _ = local
    native.stop()
    window.calls.clear()
    args = {"application": "Test", "permissions": ["observe", "interact"], "control": "Apply"}
    if block == "application":
        permissions.block("test.app", "Test", True)
    if block == "scope":
        args["plugin"] = "browser"
    if block == "visit":
        monkeypatch.setattr(app_permissions, "native_desktop", lambda: True)
        desktop.visit = computer.DesktopVisit("lease", runtime.epoch, 1, "pet", False)
    if block == "interact":
        original = runtime.host.request

        def missing_input(method, params=None):
            return {**original(method, params), "inputPermission": False}

        runtime.host.request = missing_input
    reply = json.loads(computer_tools.execute("computer_request", args))
    assert not reply.get("active") and not native.target
    assert "Test" not in str(reply)
    assert window.calls in ([], ["native.targets"])


def test_compound_ambiguous_read_cannot_be_used_to_trigger_a_second_lookup(named_window, monkeypatch):
    named_window.override["match"] = "ambiguous"

    def script(results):
        if "find" not in results:
            return [_window_call("find", "computer_request", windowId=1, ownerPid=12,
                                 permissions=["observe", "interact"], control="Save"),
                    _window_call("unexpected", view="window")]

    requests = _window_turn(monkeypatch, script)
    result = requests[-1][0]
    assert result["find"]["match"] == "ambiguous"
    assert result["unexpected"]["code"] == "TOOL_UNAVAILABLE"
    assert all(not images for _, images in requests)

def test_cancelled_desktop_stream_behind_qq_releases_only_its_ticket(local, monkeypatch):
    import asyncio
    from app.api import chat
    from app.services import delivery_ledger

    runtime, native = local[:2]
    monkeypatch.setattr(chat, "runtime", runtime)
    monkeypatch.setattr(chat.turn, "run_turn", lambda *a, **kw: pytest.fail("Queued turn ran after stop"))
    runtime.schema()

    async def exercise():
        response = chat.chat(chat.ChatIn(text="next", messageId="waiting", clientId="owner", leaseId="lease"))
        run = delivery_ledger.local_run("owner", "waiting")

        async def receive():
            while run not in runtime.queue:
                await asyncio.sleep(0.005)
            return {"type": "http.disconnect"}

        async def send(packet):
            assert not packet.get("body")

        await asyncio.wait_for(response({"type":"http", "asgi":{"spec_version":"2.3"}}, receive, send), 3)
        assert delivery_ledger.incoming_for_run(run)["status"] == "interrupted"
        assert runtime.active == "phone-turn" and not runtime.queue and native.target
        assert not runtime.interrupt_hold

    with runtime.run("phone-turn", source="qq"):
        asyncio.run(exercise())
    assert runtime.agenda.head is None


def test_active_chat_propagates_write_failure_without_leaking_presentation(local, monkeypatch):
    import asyncio
    from app.api import chat
    from starlette.requests import ClientDisconnect

    runtime = local[0]
    monkeypatch.setattr(chat, "runtime", runtime)
    runtime.schema()
    def text(*args, **kwargs):
        yield {"t": "sentence", "generation": checkpoint.generation(), "text": "partial"}

    monkeypatch.setattr(chat.turn, "run_turn", text)

    async def exercise():
        response = chat.chat(chat.ChatIn(text="hello", messageId="send", clientId="owner", leaseId="lease"))

        async def receive():
            await asyncio.Event().wait()

        async def send(packet):
            if packet["type"] == "http.response.body":
                assert packet["body"] and runtime.active and runtime.presentation
                raise OSError("fixture disconnect")

        with pytest.raises(ClientDisconnect):
            await response({"type":"http", "asgi":{"spec_version":"2.4"}}, receive, send)
        assert not runtime.active and not runtime.presentation and not runtime.queue

    asyncio.run(exercise())

@pytest.mark.parametrize('scenario', [
    'typing', 'checkbox', 'already', 'uncertain', 'changed-lease', 'revoked', 'visit',
    'expired', 'rebound', 'later-turn', 'forgotten', 'release', 'other-owner', 'failed-stop',
])
def test_interrupted_input_receipt_is_private_and_only_in_next_recent_local_lookup(local, monkeypatch, scenario):
    from app.core import db
    from app.services import coordinator, dialogue_history

    runtime, native, screen, permissions, calls = local
    monkeypatch.setattr(coordinator, 'runtime', runtime)
    runtime.schema()
    request = runtime.host.request

    def host_request(method, params=None):
        result = request(method, params)
        if method == 'native.stop' and scenario == 'failed-stop':
            raise RuntimeError('stop unavailable')
        if method == 'native.observe' and params['command'].get('view') == 'control':
            return {'view': 'control', 'match': 'unique', 'version': 1, 'enabled': True,
                    'role': 'AXCheckBox', 'checked': True, 'pixelsFollow': False}
        if method == 'native.action' and params['command']['action'] == 'set_checked':
            return {'checked': False, 'executed': scenario != 'already', 'verified': scenario != 'uncertain'}
        return result

    runtime.host.request = host_request
    with runtime.run('first', client='owner', lease='lease'):
        token = current_run.set('first')
        try:
            assert checkpoint.begin_turn('PRIVATE prompt', checkpoint.generation(), db.now_iso(), run_id='first')
            if scenario in ('checkbox', 'already', 'uncertain'):
                native.can_control = native.window_views = True
                native.execute({'action':'observe', 'view':'control', 'query':'PRIVATE label'}, for_projection=True)
                native.publish_status(1)
                native.execute({'action':'set_checked', 'checked':False}, 1)
            else:
                native.execute({'action':'observe'})
                native.execute({'action':'type', 'text':'PRIVATE draft'}, 1)
            if scenario == 'failed-stop':
                with pytest.raises(RuntimeError):
                    native.interrupt_desktop('first')
            else:
                native.interrupt_desktop('first')
            checkpoint.interrupt_turn('PRIVATE prompt', '', run_id='first')
        finally:
            current_run.reset(token)

    if scenario == 'visit':
        screen.visit = object()
        native.end_visit(screen.visit)
    if scenario == 'expired':
        native.last_input.dispatched -= 46
    if scenario == 'revoked':
        permissions.consent(False)
    if scenario == 'release':
        native.stop()
    if scenario == 'rebound':
        native.start(1, 12, ['observe', 'interact'], 'owner', 'lease')
    if scenario == 'changed-lease':
        runtime.owner['leaseId'] = 'new'
    if scenario == 'later-turn':
        assert checkpoint.begin_turn('middle', checkpoint.generation(), db.now_iso(), run_id='middle')
    if scenario == 'forgotten':
        with db.tx() as conn:
            conn.execute("DELETE FROM messages WHERE run_id='first'")
    if scenario == 'other-owner':
        with db.tx() as conn:
            conn.execute("UPDATE run_audiences SET audience='external' WHERE run_id='first'")

    with runtime.run('next', client='owner', lease=runtime.owner['leaseId']):
        token = current_run.set('next')
        try:
            assert checkpoint.begin_turn('Wait, did you do it?', checkpoint.generation(), db.now_iso(), run_id='next')
            before = list(calls)
            page = dialogue_history.read({})
            assert 'error' not in page
            assert 'PRIVATE' not in str(page)
            assert 'lastDesktopInput' not in dialogue_history.read({'query':'draft'})
            assert 'lastDesktopInput' not in dialogue_history.read({'beforeSeq':2})
            assert calls == before
            if scenario in ('typing', 'checkbox', 'already', 'uncertain'):
                receipt = page['lastDesktopInput']
                assert receipt['action'] == ('type' if scenario == 'typing' else 'set_checked')
                if scenario in ('checkbox', 'already'):
                    assert receipt['outcome'] == 'verified' and receipt['checked'] is False
                else:
                    assert receipt['outcome'] == 'unconfirmed' and 'checked' not in receipt
                assert set(receipt) <= {'action', 'outcome', 'checked', 'notice'}
                assert not native.target and not native.observation
            else:
                assert 'lastDesktopInput' not in page
        finally:
            current_run.reset(token)


@pytest.mark.parametrize('case', ['missing', 'different-row', 'old-presentation', 'wrong-client'])
def test_unmatched_early_stop_cannot_retire_a_later_local_reply(local, monkeypatch, case):
    from app.api import chat
    from app.core import db
    runtime = local[0]
    runtime.schema()
    monkeypatch.setattr(chat, 'runtime', runtime)
    generation = checkpoint.generation()
    owner = dict(clientId='owner', leaseId='lease')
    old = runtime.enqueue('meeting', 'another' if case == 'wrong-client' else 'owner', 'old-id', 'same text')
    if case == 'old-presentation':
        assert checkpoint.begin_turn('same text', generation, 'old', run_id=old['run_id'])
        checkpoint.finish_turn(generation, 'old')
    newer = runtime.enqueue('meeting', 'owner', 'next-id', 'same text')
    with runtime.run(newer['run_id'], client='owner', lease='lease'):
        assert checkpoint.begin_turn('same text', generation, 'new', run_id=newer['run_id'])
        assert checkpoint.append_sentence('new answer', generation, 'new')
        token = runtime.present(newer['run_id'], generation)
    before = db.query("SELECT id,status FROM runs ORDER BY rowid")
    response = chat.interrupt(chat.InterruptIn(**owner, generation=generation, user='same text',
        messageId='absent' if case == 'missing' else 'old-id',
        runId=newer['run_id'] if case == 'different-row' else None))
    assert runtime.presentation and runtime.presentation['token'] == token
    assert int(response.headers['x-momo-generation']) == generation == checkpoint.generation()
    assert db.query("SELECT id,status FROM runs ORDER BY rowid") == before


@pytest.mark.parametrize('order', ['stop-first', 'stream-first', 'newer-finished'])
def test_first_sentence_handoff_settles_only_its_own_run_across_http_cleanup(local, monkeypatch, order):
    from app.api import chat
    from app.core import db
    from app.services import coordinator, dialogue_history

    runtime, native, _, _, calls = local
    monkeypatch.setattr(chat, 'runtime', runtime)
    monkeypatch.setattr(coordinator, 'runtime', runtime)
    runtime.schema()
    row = runtime.enqueue('meeting', 'owner', 'early', 'write')
    rid = row['run_id']
    generation = checkpoint.generation()
    request = chat.InterruptIn(clientId='owner', leaseId='lease', user='write',
                               messageId='early', generation=generation)
    with runtime.run(rid, client='owner', lease='lease'):
        token = current_run.set(rid)
        try:
            assert checkpoint.begin_turn('write', generation, 'orig', run_id=rid)
            native.execute({'action':'observe'})
            native.execute({'action':'type','text':'hidden content'}, 1)
            if order == 'stop-first':
                chat.interrupt(request)
            else:
                chat._stop_desktop(rid)
            checkpoint.discard_unanswered_turn(generation, 'orig')
            checkpoint.finish_turn(generation, 'orig', 'interrupted' if order == 'stop-first' else 'failed')
        finally:
            current_run.reset(token)
    assert calls.count('native.stop') == 1
    if order == 'newer-finished':
        assert checkpoint.begin_turn('other', generation, 'newer', run_id='other')
        checkpoint.finish_turn(generation, 'newer')
        assert int(chat.interrupt(request).headers['x-momo-generation']) == generation
        return
    # Both a late receipt and a duplicate receipt must be safe.
    assert int(chat.interrupt(request).headers['x-momo-generation']) == generation + 1
    assert db.query("SELECT status FROM runs WHERE id=?", (rid,))[0]['status'] == 'interrupted'
    with runtime.run('next', client='owner', lease='lease'):
        token = current_run.set('next')
        try:
            assert checkpoint.begin_turn('did it work?', generation + 1, 'later', run_id='next')
            result = dialogue_history.read({})
            assert result['lastDesktopInput']['outcome'] == 'unconfirmed'
            assert not result['messages']
        finally:
            current_run.reset(token)


def test_pi_production_provider_can_release_window_without_compacting_small_receipts(
        named_window, local, monkeypatch):
    """The real HTTP provider can start a summary in parallel with the next tool.
    A scripted callback bypasses that path entirely.
    """
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from app.core import state
    from app.services import coordinator, pi_transport, turn

    runtime, control = local[:2]
    control.stop()
    named_window.calls.clear()
    request = runtime.host.request
    effects = []
    def host(method, params=None):
        reply = request(method, params)
        if method == 'native.start':
            reply.update(observationProtocol=1, controlProtocol=1)
        if method == 'native.action':
            effects.append(params['command']['action'])
            return {'executed':True, 'verified':True, 'checked':True}
        return reply
    runtime.host.request = host

    steps = []
    summaries = []
    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            packet = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            rows = packet['messages']
            if rows[0]['content'].startswith('Summarize completed tool steps.'):
                summaries.append(rows)
                delta = {'content':'Control read.'}
            else:
                tools = {tool['function']['name'] for tool in packet.get('tools', [])}
                receipts = [row for row in rows if row['role'] == 'tool']
                previous = json.loads(receipts[-1]['content']) if receipts else {}
                steps.append((tools, previous))
                plan = [
                    ('computer_request', {'application':'Test', 'permissions':['observe', 'interact'],
                                          'control':'显示网格'}),
                    ('computer_action', {'action':'set_checked','checked':True,'version':previous.get('version')}),
                    ('computer_observe', {'view':'status'}),
                    ('computer_release', {}),
                ]
                if len(steps) <= len(plan):
                    name, arguments = plan[len(steps)-1]
                    delta = {'tool_calls':[{'index':0, **_window_call('tool-'+str(len(steps)), name, **arguments)}]}
                else:
                    delta = {'content':'Checked.'}
            row = {'choices':[{'index':0, 'delta':{'role':'assistant', **delta},
                               'finish_reason':'tool_calls' if 'tool_calls' in delta else 'stop'}]}
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            self.wfile.write(('data: '+json.dumps(row)+'\n\ndata: [DONE]\n\n').encode())

    server = ThreadingHTTPServer(('127.0.0.1',0),Provider)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        monkeypatch.setattr(coordinator, 'runtime', runtime)
        monkeypatch.setattr(pi_transport, 'callback_model', lambda:False)
        cfg = state.load()
        cfg['settings']['llm'].update(url='http://127.0.0.1:'+str(server.server_port), model='local', key='test',
                                      thinking=False, contextWindow=32768, maxOutputTokens=4096)
        state.write_state(cfg)
        # Bindings are scoped to model identity. Configure before acquisition.
        events = list(turn.run_turn('请打开测试窗口中的网格，读回状态再释放。',
            presentation={'avatarId':'momo-k1','revision':'1','expressionState':{'name':None,'intensity':0}},
            run_id=current_run.get()))
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
    assert effects == ['set_checked']
    assert not [e for e in events if e['t']=='error'], events
    assert [e['text'] for e in events if e['t']=='sentence'] == ['Checked.']
    assert len(steps) == 5 and not summaries
    assert steps[2][1]['verified'] and steps[2][1]['checked']
    assert not steps[4][1]['active'] and 'computer_action' not in steps[4][0]
    assert control.target is None
