"""013 isolation: no player APIs, QQ login or player data."""
import asyncio,base64,io,json
from functools import partial
import pytest,httpx
from PIL import Image
from app.services import compress
from app.core import db,state
from app.services import vision,checkpoint,turn, prompt_projection
from app.services.context_policy import estimate
from app.services.archive import export_data,import_data

def png(size=(50,30),color='red'):
    out=io.BytesIO();Image.new('RGB',size,color).save(out,'PNG');return out.getvalue()

def configured():
    cfg={**state.DEFAULT_STATE['settings']['llm'],'url':'http://vision.invalid','model':'test','vision':True}
    vision.schema()
    with db.tx() as c:c.execute('INSERT INTO vision_proofs VALUES(?,?)',(vision.fingerprint(cfg),0))
    values=state.normalize_state({});values['settings']['llm']=cfg;state.write_state(values);return cfg

def test_pixels_metadata_bounds():
    out=io.BytesIO();im=Image.new('RGB',(2000,1000),'blue');exif=Image.Exif();exif[270]='private metadata';im.save(out,'JPEG',exif=exif)
    item=vision.store(out.getvalue());raw,mime=vision.body(item['id'])
    assert (item['width'],item['height'])==(1536,768)
    assert mime=='image/jpeg' and b'private metadata' not in raw
    for bad in [b'<svg></svg>',b'x'*(vision.MAX_BYTES+1),png((5000,4100))]:
        with pytest.raises(vision.VisionError):vision.store(bad)

def test_gif_scope_ids():
    out=io.BytesIO();Image.new('RGB',(10,10),'red').save(out,'GIF',save_all=True,append_images=[Image.new('RGB',(10,10),'blue')])
    item=vision.store(out.getvalue(),audience='contact:alice');assert item['animated']
    with pytest.raises(vision.VisionError):vision.validate_ids([item['id']],audience='owner')
    with pytest.raises(vision.VisionError):vision.validate_ids([item['id']]*2,audience='contact:alice')
    with pytest.raises(vision.VisionError):vision.body('../momo.yaml')

def test_proof_and_config_changes():
    cfg=configured();assert vision.enabled(cfg)
    for field in ['url','key','model']:assert not vision.enabled({**cfg,field:'different'})
    assert not vision.enabled({**cfg,'vision':False})
    from app.services import state as service
    with pytest.raises(ValueError):service.replace({'settings':{'llm':{**cfg,'model':'other'}}})

def test_ephemeral_payload_and_revocation():
    cfg=configured();item=vision.store(png());messages=[{'role':'user','content':vision.parts('look',[item['id']],audience='owner',cfg=cfg)}]
    sent=vision.materialize(messages,cfg,'owner')
    assert sent[0]['content'][-1]['image_url']['url'].startswith('data:image/jpeg;base64,')
    assert 'base64' not in json.dumps(messages) and estimate(messages)<10000
    assert estimate([{'role':'user','content':[{'type':'image_url','image_url':{'url':'x'*1000000},'vision_tokens':2048}]}])<3000
    cfg['vision']=False;values=state.load();values['settings']['llm']=cfg;state.write_state(values)
    with pytest.raises(vision.VisionError):vision.materialize(messages,cfg,'owner')

def test_history_compact_reopen_backup():
    from app.services import dialogue_history
    cfg=configured();item=vision.store(png());gen=checkpoint.generation();at=db.now_iso()
    checkpoint.begin_turn('look',gen,at);rid=checkpoint.current_run(gen,at);vision.bind(rid,[item['id']],'owner')
    checkpoint.append_sentence('It is red.',gen,at);checkpoint.acknowledge(rid,'It is red.',gen);checkpoint.finish_turn(gen,at)
    assert checkpoint.live_messages()[0]['images'][0]['id']==item['id']
    assert item['id'] not in json.dumps(prompt_projection.build_messages(state.load(),'what color?'))
    compact=prompt_projection.build_messages(state.load(),'',for_compact=True)
    assert item['id'] in json.dumps(compact) and 'image_url' not in json.dumps(compact)
    assert json.loads(dialogue_history.read_image({'imageId':item['id']}))=={'imageId':item['id']}
    with checkpoint.audience_scope('other'):
        with pytest.raises(vision.VisionError):dialogue_history.read_image({'imageId':item['id']})
    vision.remove_draft(item['id']);assert vision.body(item['id'])
    backup=export_data();import_data(backup);assert vision.body(item['id'])

def test_image_only_turn(monkeypatch):
    cfg=configured();item=vision.store(png());seen=[]
    monkeypatch.setattr(compress,'guard_request',lambda *a,**k:None);monkeypatch.setattr(compress,'maybe_compress',lambda *a,**k:None)
    def stream(config,messages,**kwargs):seen.append(messages);yield {'type':'text','delta':'A red image.'}
    monkeypatch.setattr(turn.llm,'chat_stream',stream)
    events=list(turn.run_turn('',image_ids=[item['id']]))
    assert any(e.get('text')=='A red image.' for e in events)
    assert seen[0][-1]['content'][-1]['image_url']['url'].startswith('data:')
    assert 'base64' not in json.dumps(checkpoint.live_messages())

@pytest.mark.parametrize('mode',['success','ignored','timeout','auth'])
def test_probe_content_not_http(monkeypatch,mode):
    cfg={'url':'http://test.invalid','key':'private','model':'vision'}
    monkeypatch.setattr(vision.secrets,'choice',lambda _: '2')
    class Client:
        def __init__(self,**kwargs):pass
        async def __aenter__(self):return self
        async def __aexit__(self,*args):pass
        async def post(self,url,**kwargs):
            parts=kwargs['json']['messages'][0]['content'];assert '222222' not in parts[0]['text']
            assert Image.open(io.BytesIO(base64.b64decode(parts[1]['image_url']['url'].split(',')[1]))).size==(360,100)
            if mode=='timeout':raise httpx.ReadTimeout('timeout')
            return httpx.Response(401 if mode=='auth' else 200,json={'choices':[{'message':{'content':'222222' if mode=='success' else 'OK'}}]})
    monkeypatch.setattr(vision.httpx,'AsyncClient',Client);result=asyncio.run(vision.probe(cfg))
    assert result['ok']==(mode=='success') and vision.verified(cfg)==(mode=='success')

def test_deletion_is_durable_but_keeps_reference():
    configured();item=vision.store(png());gen=checkpoint.generation();at=db.now_iso()
    checkpoint.begin_turn('photo',gen,at);rid=checkpoint.current_run(gen,at);vision.bind(rid,[item['id']],'owner')
    checkpoint.append_sentence('red',gen,at);checkpoint.acknowledge(rid,'red',gen)
    vision.remove_image(item['id'])
    assert vision.for_run(rid)[0]['unavailable']
    with pytest.raises(vision.VisionError):vision.body(item['id'])
    assert 'image_url' not in json.dumps(prompt_projection.build_messages(state.load(),'what was it?'))


def test_incoming_qq_images_match_the_admitted_event_and_conversation(monkeypatch, enabled_qq_mod):
    from app.services.social import social,SocialError
    from app.services.coordinator import Coordinator,current_run
    from conftest import configured_native_social
    configured()
    account=configured_native_social(social,permissions={'receive':True,'reply':True,'media':True})
    raw=social._read();raw['qq']['ownerPeerId']='20002';social._write(raw)
    coordinator=Coordinator()
    refs=[{'kind':'image','elementId':'element1','messageId':'msg1','name':'photo.png','size':100}]
    incoming=coordinator.enqueue('qq',account['accountId'],'msg1','[image]',self_id='10001',peer_id='20002',sender_id='20002',audience='owner',policy_revision=str(account['policyRevision']),attachments=refs)
    token=current_run.set(incoming['run_id'])
    try:
        args={'peerId':'20002','messageId':'msg1','elementId':'element1'}
        assert social.authorize_action('media.incoming',args)['action']=='media.incoming'
        with pytest.raises(SocialError):social.authorize_action('media.fetch',{**args,'peerId':'30003'},audience=social._audience(social._account('qq'),'20002'))
        with pytest.raises(SocialError):social.authorize_action('media.incoming',{**args,'elementId':'other'})
        def action(name,args):
            auth=social.authorize_action(name,args)
            raw={'name':'photo.png','mime':'image/png','dataBase64':base64.b64encode(png()).decode()}
            return {'result':social.filter_action_result(auth,raw)}
        monkeypatch.setattr(coordinator,'social_action',action)
        ids=vision.qq_images(incoming, partial(coordinator.social_action, "media.incoming"))
        assert len(ids)==1 and vision.for_run(incoming['run_id'])[0]['id']==ids[0]
        social.put('qq',{'allowlistEnabled':True, 'allowlist':[]})
        with pytest.raises(vision.VisionError):vision.body(ids[0])
    finally:current_run.reset(token)


@pytest.mark.parametrize('mode,transparency,lower', [
    ('RGB', {}, 0),
    ('RGB', {'transparency': (0, 0, 0)}, 255),
    ('RGBA', {}, 127),
])
def test_pre_sized_png_keeps_orientation_alpha_and_no_metadata(mode, transparency, lower):
    source = Image.new(mode, (48, 32), 'red')
    source.paste((0, 0, 0, 128) if mode == 'RGBA' else (0, 0, 0), (24, 0, 48, 32))
    exif = Image.Exif()
    exif[270], exif[274] = 'private annotation', 6
    raw = io.BytesIO()
    source.save(raw, 'PNG', exif=exif, icc_profile=b'private profile', **transparency)
    data, w, h, animated = vision.normalize(raw.getvalue(), max_edge=512)
    assert (w, h, animated) == (32, 48, False)
    assert b'private' not in data
    with Image.open(io.BytesIO(data)) as normalized:
        assert not normalized.getexif() and 'icc_profile' not in normalized.info
        red, green, blue = normalized.getpixel((16, 12))
        assert red > 245 and max(green, blue) < 10
        assert all(abs(c - lower) < 10 for c in normalized.getpixel((16, 36)))


def test_transparent_image_preserves_black_details_on_white():
    source=Image.new('RGBA',(40,40),(0,0,0,0))
    for x in range(12,28):
        for y in range(12,28):source.putpixel((x,y),(0,0,0,255))
    out=io.BytesIO();source.save(out,'PNG');image=vision.store(out.getvalue())
    normalized=Image.open(io.BytesIO(vision.body(image['id'])[0]))
    assert min(normalized.getpixel((0,0)))>240
    assert max(normalized.getpixel((20,20)))<20

def test_binding_revocation_finishes_the_started_turn(monkeypatch):
    configured();item=vision.store(png())
    def revoked(*args,**kwargs):raise vision.VisionError('vision.unavailable')
    monkeypatch.setattr(vision,'bind',revoked)
    events=list(turn.run_turn('look',image_ids=[item['id']]))
    assert events[-1]['t']=='error' and events[-1]['message']=='vision.unavailable'
    assert db.query('SELECT status FROM runs')[-1]['status']=='failed'
    assert checkpoint.live_messages()==[]

def test_historical_pixels_yield_to_current_image_and_real_tool_budget():
    from app.services.context_policy import Budget
    cfg=configured();image=vision.store(png((1026,1026)));iid=image['id']
    messages=[{'role':'user','content':vision.parts('old',[iid],audience='owner',cfg=cfg)} for _ in range(4)]
    messages.append({'role':'user','content':vision.parts('current',[iid],audience='owner',cfg=cfg)})
    tools=[{'description':'tool specification '*200}]
    assert estimate(messages,tools)>Budget.from_config(cfg).safe
    vision.fit_history(messages,cfg,tools)
    assert estimate(messages,tools)<=Budget.from_config(cfg).safe
    assert any(p['type']=='image_url' for p in messages[-1]['content'])
    assert all(any(iid in p.get('text','') for p in m['content']) for m in messages)
    assert sum(p['type']=='image_url' for m in messages for p in m['content'])<5


def test_screenshot_reservation_sheds_old_pixels_but_retains_current_upload():
    cfg=configured()
    cfg.update(contextWindow=9000,maxOutputTokens=1000)
    image=vision.store(png((32,32)))
    messages=[{'role':'user','content':vision.parts(label,[image['id']],audience='owner',cfg=cfg)} for label in ('old','current')]
    reserve=[{'role':'user','content':[{'type':'image_url','image_url':{'url':'momo-observation:pending'},'vision_tokens':4096}]}]
    vision.fit_history(messages,cfg,extra_messages=reserve)
    assert not any(p['type']=='image_url' for p in messages[0]['content'])
    assert any(p['type']=='image_url' for p in messages[1]['content'])


def test_turn_observation_followup_keeps_saved_image_costs_and_reservation(monkeypatch):
    from app.services import computer_tools
    from app.services.native_control import native_control
    from app.services.coordinator import current_run
    cfg=configured()
    values=state.load()
    values['settings']['llm'].update(contextWindow=32000,maxOutputTokens=1000)
    state.write_state(values)
    item=vision.store(png((32,32)))
    gen=checkpoint.generation();at=db.now_iso()
    checkpoint.begin_turn('earlier image',gen,at)
    rid=checkpoint.current_run(gen,at)
    vision.bind(rid,[item['id']],'owner')
    checkpoint.append_sentence('Earlier red image.',gen,at)
    checkpoint.acknowledge(rid,'Earlier red image.',gen)
    checkpoint.finish_turn(gen,at)
    monkeypatch.setattr(computer_tools,'require_local',lambda:'observe-turn')
    monkeypatch.setattr(computer_tools,'declarations',lambda *_:[{'type':'function','function':{'name':'computer_observe','description':'Observe approved window','parameters':{'type':'object','properties':{}}}}])
    monkeypatch.setattr(native_control,'execute',lambda *a,**k:{'data':base64.b64encode(png((32,32))).decode(),'version':1})
    monkeypatch.setattr(native_control,'validate',lambda *_:None)
    monkeypatch.setattr(native_control,'bind_observation',lambda generation,version,dimensions:{'imageWidth':dimensions['width'],'imageHeight':dimensions['height'],'coordinateSpace':'image-pixels'})
    # Keep the real guard but suppress unrelated asynchronous background maintenance.
    monkeypatch.setattr(compress,'maybe_compress',lambda *a,**k:False)
    guard=compress.guard_request
    reservations=[]
    def checked_guard(*args,**kwargs):
        reservations.append(kwargs.get('extra_messages'))
        return guard(*args,**kwargs)
    monkeypatch.setattr(compress,'guard_request',checked_guard)
    requests=[]
    def stream(config,messages,**kwargs):
        requests.append(messages)
        if len(requests)==1:
            yield {'type':'tool_calls','calls':[{'id':'observe','type':'function','function':{'name':'computer_observe','arguments':'{}'}}]}
        else:
            assert sum(p.get('type')=='image_url' for m in messages if isinstance(m.get('content'),list) for p in m['content'])==2
            assert 'vision_tokens' not in json.dumps(messages)
            assert 'momo-observation:' not in json.dumps(messages)
            yield {'type':'text','delta':'The approved window is visible.'}
    monkeypatch.setattr(turn.llm,'chat_stream',stream)
    token=current_run.set('observe-turn')
    try: events=list(turn.run_turn('Observe the approved window.', image_ids=[item['id']]))
    finally: current_run.reset(token)
    assert not [e for e in events if e['t']=='error']
    assert any(e.get('text')=='The approved window is visible.' for e in events)
    assert not reservations[0] and reservations[1]
    assert 'base64' not in json.dumps(checkpoint.live_messages())


def test_observation_capacity_maintenance_finishes_before_fresh_capture(monkeypatch):
    from types import SimpleNamespace
    from app.services import computer_tools
    from app.services.native_control import native_control
    from app.services.coordinator import current_run
    configured();values=state.load();values['settings']['llm']['contextWindow']=100000;state.write_state(values)
    now=[0];captures=[];requests=[]
    monkeypatch.setattr(computer_tools,'time',SimpleNamespace(monotonic=lambda:now[0]))
    monkeypatch.setattr(computer_tools,'require_local',lambda:'preflight-turn')
    monkeypatch.setattr(computer_tools,'declarations',lambda *_:[{'type':'function','function':{'name':'computer_observe','parameters':{'type':'object','properties':{}}}}])
    monkeypatch.setattr(native_control,'validate',lambda *_:None)
    monkeypatch.setattr(native_control,'bind_observation',lambda generation,version,dimensions:{'imageWidth':dimensions['width'],'imageHeight':dimensions['height'],'coordinateSpace':'image-pixels'})
    def capture(*args,**kwargs):
        captures.append(now[0]);return {'data':base64.b64encode(png()).decode(),'version':1}
    monkeypatch.setattr(native_control,'execute',capture)
    real_guard=compress.guard_request
    def guard(*args,**kwargs):
        if kwargs.get('extra_messages') and not captures:now[0]+=20
        return real_guard(*args,**kwargs)
    monkeypatch.setattr(compress,'guard_request',guard)
    monkeypatch.setattr(compress,'maybe_compress',lambda *a,**k:False)
    def stream(config,messages,**kwargs):
        requests.append(messages)
        if len(requests)==1:yield {'type':'tool_calls','calls':[{'id':'observe','type':'function','function':{'name':'computer_observe','arguments':'{}'}}]}
        else:yield {'type':'text','delta':'Fresh observation received.'}
    monkeypatch.setattr(turn.llm,'chat_stream',stream)
    token=current_run.set('preflight-turn')
    try:events=list(turn.run_turn('Observe.'))
    finally:current_run.reset(token)
    assert captures==[20]
    assert any(e.get('text')=='Fresh observation received.' for e in events)
    assert not [e for e in events if e['t']=='error']


def test_observation_preflight_capacity_failure_never_captures_or_claims_pixels(monkeypatch):
    from app.services import computer_tools
    from app.services.native_control import native_control
    from app.services.coordinator import current_run
    from app.contracts.errors import LlmError
    configured()
    captures=[];requests=[]
    monkeypatch.setattr(computer_tools,'require_local',lambda:'denied-preflight')
    monkeypatch.setattr(computer_tools,'declarations',lambda *_:[{'type':'function','function':{'name':'computer_observe','parameters':{'type':'object','properties':{}}}}])
    monkeypatch.setattr(native_control,'execute',lambda *a,**k:captures.append(True))
    real_guard=compress.guard_request
    def guard(*args,**kwargs):
        if kwargs.get('extra_messages'):raise LlmError('Context capacity reached; please retry after maintenance')
        return real_guard(*args,**kwargs)
    monkeypatch.setattr(compress,'guard_request',guard)
    monkeypatch.setattr(compress,'maybe_compress',lambda *a,**k:False)
    def stream(config,messages,**kwargs):
        requests.append(messages)
        if len(requests)==1:yield {'type':'tool_calls','calls':[{'id':'observe','type':'function','function':{'name':'computer_observe','arguments':'{}'}}]}
        else:
            result=json.loads(messages[-1]['content'])
            assert result['code']=='COMPUTER_CONTEXT_CAPACITY' and not result.get('pixelsFollow')
            yield {'type':'text','delta':'Observation is unavailable at this context capacity.'}
    monkeypatch.setattr(turn.llm,'chat_stream',stream)
    token=current_run.set('denied-preflight')
    try:events=list(turn.run_turn('Observe.'))
    finally:current_run.reset(token)
    assert not captures
    assert any(e.get('text')=='Observation is unavailable at this context capacity.' for e in events)


@pytest.mark.parametrize('available,expected_edge', [(7000,1024),(4000,512),(2500,None)])
@pytest.mark.parametrize('initial_bounds',[None,{'width':1536,'height':200}])
def test_default_32k_turn_selects_readable_resolution_with_real_guard(monkeypatch,available,expected_edge,initial_bounds):
    from app.services import computer_tools
    from app.services.native_control import native_control
    from app.services.coordinator import current_run
    from app.services.context_policy import Budget
    configured();values=state.load();values['settings']['llm'].update(contextWindow=32768,maxOutputTokens=4096);state.write_state(values)
    cfg=values['settings']['llm'];budget=Budget.from_config(cfg)
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'')
    declared=turn.TOOLS + [{'type':'function','function':{'name':'computer_observe','parameters':{'type':'object','properties':{}}}}]
    overhead=estimate(prompt_projection.build_messages(values,'Observe.'),declared)
    header_size=budget.safe-available-overhead
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'H'*header_size)
    assert estimate(prompt_projection.build_messages(values,'Observe.'),declared)==budget.safe-available
    monkeypatch.setattr(computer_tools,'require_local',lambda:'adaptive-turn')
    monkeypatch.setattr(computer_tools,'declarations',lambda *_:[{'type':'function','function':{'name':'computer_observe','parameters':{'type':'object','properties':{}}}}])
    # A narrow window may become square before the helper captures it.
    monkeypatch.setattr(native_control,'target',{'bounds':initial_bounds} if initial_bounds else None)
    monkeypatch.setattr(native_control,'validate',lambda *_:None)
    monkeypatch.setattr(native_control,'bind_observation',lambda generation,version,dimensions:{'imageWidth':dimensions['width'],'imageHeight':dimensions['height'],'coordinateSpace':'image-pixels'})
    captured=[];requests=[]
    raw=png((1600,1600))
    def capture(*args,**kwargs):
        captured.append(True);return {'data':base64.b64encode(raw).decode(),'version':1}
    monkeypatch.setattr(native_control,'execute',capture)
    # No old prefix exists to summarize; the real hard guard must try smaller images.
    monkeypatch.setattr(compress,'maybe_compress',lambda *a,**k:False)
    def stream(config,messages,**kwargs):
        requests.append(messages)
        if len(requests)==1:
            yield {'type':'tool_calls','calls':[{'id':'observe','type':'function','function':{'name':'computer_observe','arguments':'{}'}}]}
        else:
            if expected_edge is None:
                assert json.loads(messages[-1]['content'])['code']=='COMPUTER_CONTEXT_CAPACITY'
            else:
                receipt=json.loads(next(m['content'] for m in messages if m.get('role')=='tool'))
                assert receipt['imageWidth']==receipt['imageHeight']==expected_edge
                image=messages[-1]['content'][-1]['image_url']['url'].split(',')[1]
                assert Image.open(io.BytesIO(base64.b64decode(image))).size==(expected_edge,expected_edge)
            yield {'type':'text','delta':'Observation handling finished.'}
    monkeypatch.setattr(turn.llm,'chat_stream',stream)
    token=current_run.set('adaptive-turn')
    try:events=list(turn.run_turn('Observe.'))
    finally:
        computer_tools._pending.pop('adaptive-turn',None)
        current_run.reset(token)
    assert len(captured)==(0 if expected_edge is None else 1)
    assert not [e for e in events if e['t']=='error']


def test_proactive_turn_reduces_large_snapshot_without_waiting_or_resetting_ttl(monkeypatch):
    from app.services import computer_tools
    from app.services.coordinator import current_run
    from app.services.context_policy import Budget
    configured();values=state.load();values['settings']['llm'].update(contextWindow=32768,maxOutputTokens=4096);state.write_state(values)
    cfg=values['settings']['llm'];observation={'source':'fixture','observedAt':1}
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'')
    overhead=estimate(prompt_projection.build_messages(values,'',observation=observation),[])
    header_size=Budget.from_config(cfg).safe-6000-overhead
    monkeypatch.setattr(prompt_projection,'build_system_prompt',lambda *a,**k:'H'*header_size)
    monkeypatch.setattr(computer_tools,'require_local',lambda:'reaction-turn')
    monkeypatch.setattr(computer_tools,'declarations',lambda *_:[])
    monkeypatch.setattr(compress,'maybe_compress',lambda *a,**k:False)
    token=current_run.set('reaction-turn')
    try:
        computer_tools.stage(png((1600,1600)),lambda:None)
        deadline=computer_tools._pending['reaction-turn'][0]
        real_project=computer_tools.project
        def project(*args,**kwargs):
            assert computer_tools._pending['reaction-turn'][0]==deadline
            return real_project(*args,**kwargs)
        monkeypatch.setattr(computer_tools,'project',project)
        def stream(config,messages,**kwargs):
            assert kwargs['tools']==[]
            image=messages[-1]['content'][-1]['image_url']['url'].split(',')[1]
            assert Image.open(io.BytesIO(base64.b64decode(image))).size==(1024,1024)
            yield {'type':'text','delta':'The screen changed.'}
        monkeypatch.setattr(turn.llm,'chat_stream',stream)
        events=list(turn.run_turn('',observation=observation))
        assert any(e.get('text')=='The screen changed.' for e in events)
        assert not [e for e in events if e['t']=='error']
    finally:current_run.reset(token)


@pytest.mark.parametrize("fmt", ["GIF", "WEBP", "PNG"])
def test_qq_animation_includes_later_visible_frames(fmt):
    frames = [Image.new("RGB", (60, 40), color) for color in ("white", "red", "blue")]
    out = io.BytesIO()
    frames[0].save(out, fmt, save_all=True, append_images=frames[1:], duration=150, loop=0, lossless=True)
    data, width, height, animated = vision.normalize(out.getvalue(), qq_media=True)
    assert animated and (width, height) == (180, 40)
    sampled = Image.open(io.BytesIO(data))
    assert min(sampled.getpixel((30, 20))) > 230
    assert sampled.getpixel((90, 20))[0] > 230
    assert sampled.getpixel((150, 20))[2] > 230


def test_qq_image_retry_refetches_only_missing_elements(monkeypatch, enabled_qq_mod):
    from app.services.social import social
    from app.services.coordinator import Coordinator
    from conftest import configured_native_social
    configured()
    account = configured_native_social(social)
    peer = "20002"
    audience = social._audience(social._account("qq"), peer)
    core = Coordinator()
    refs = [{"kind": "image", "elementId": element, "messageId": "received"} for element in ["bad", "good"]]
    row = core.enqueue("qq", account["accountId"], "received", "[images]", self_id="10001",
                       peer_id=peer, sender_id=peer, audience=audience,
                       policy_revision=str(account["policyRevision"]), attachments=refs)
    calls = []
    def fetch(_, params):
        calls.append(params["elementId"])
        if calls == ["bad"]:
            raise ValueError("temporary fetch failure")
        return {"result": {"dataBase64": base64.b64encode(png()).decode()}}
    monkeypatch.setattr(core, "social_action", fetch)
    first = vision.qq_images(row, partial(core.social_action, "media.incoming"))
    second = vision.qq_images(row, partial(core.social_action, "media.incoming"))
    assert len(first) == 1 and len(second) == 2 and second[1] == first[0]
    assert calls == ["bad", "good", "bad"]
    vision.remove_image(first[0])
    assert vision.qq_images(row, partial(core.social_action, "media.incoming")) == [second[0]]
    assert calls == ["bad", "good", "bad"]


def test_qq_shelf_preview_reaches_next_model_round_and_never_persists(monkeypatch, enabled_qq_mod):
    from app.services.social import social
    from conftest import configured_native_social
    configured()
    configured_native_social(social)
    key = 'a'*64
    auth = social.authorize_action('stickers.preview', {'stickerId':key}, local_owner=True)
    requests = []
    def tool_result(call, *args, **kwargs):
        preview = vision.prepare_sticker_preview({'dataBase64':base64.b64encode(png()).decode()}, auth)
        assert preview['previewStatus'] == 'ready'
        return {'role':'tool','tool_call_id':call['id'],'content':json.dumps({'result':preview})}
    def stream(cfg, messages, **kwargs):
        requests.append(messages)
        if len(requests) == 1:
            yield {'type':'tool_calls','calls':[{'id':'preview-1','type':'function','function':{
                'name':'qq_read','arguments':json.dumps({'operation':'sticker_preview','stickerId':key})}}]}
        else:
            yield {'type':'text','delta':'It is red.'}
    monkeypatch.setattr(turn, 'run_call', tool_result)
    monkeypatch.setattr(turn.llm, 'chat_stream', stream)
    events = list(turn.run_turn('Pick a sticker.'))
    assert any(e.get('text') == 'It is red.' for e in events)
    assert len(requests) == 2
    result = next(m for m in requests[-1] if m['role'] == 'tool')
    assert 'base64' not in result['content']
    assert requests[-1][-1]['content'][-1]['image_url']['url'].startswith('data:image/jpeg;base64,')
    assert not db.query('SELECT 1 FROM vision_images')
    assert not db.query('SELECT 1 FROM run_images')


def test_qq_shelf_preview_rechecks_scope_and_expiry(enabled_qq_mod):
    from app.services.social import social
    from conftest import configured_native_social
    cfg=configured()
    configured_native_social(social)
    auth=social.authorize_action('stickers.preview', {'stickerId':'a'*64}, local_owner=True)
    with vision.sticker_preview_scope({}):
        preview = vision.prepare_sticker_preview({'dataBase64':base64.b64encode(png()).decode()}, auth)
        messages = [{'role':'user', 'content':vision.sticker_preview_parts([preview['previewId']])}]
        assert 'base64' not in json.dumps(vision.materialize(messages,cfg,'different'))
        social.put('qq',{'allowlistEnabled':True,'allowlist':[]})
        assert 'base64' not in json.dumps(vision.materialize(messages,cfg,'owner'))
    assert 'base64' not in json.dumps(vision.materialize(messages,cfg,'owner'))


def test_mixed_sticker_failure_reports_cause_and_still_supplies_the_other_image(monkeypatch, enabled_qq_mod):
    from app.services import dialogue_input
    from app.services.social import social
    from app.services.coordinator import Coordinator
    from conftest import configured_native_social
    cfg=configured()
    account=configured_native_social(social)
    core=Coordinator()
    peer='20002'
    audience=social._audience(social._account('qq'),peer)
    refs=[{'kind':'image','elementId':element,'messageId':'mixed'} for element in ('corrupt','good')]
    row=core.enqueue('qq',account['accountId'],'mixed','[stickers]',self_id='10001',peer_id=peer,
                     sender_id=peer,audience=audience,policy_revision=str(account['policyRevision']),attachments=refs)
    def fetch(_,args):
        raw=png() if args['elementId']=='good' else b'GIF89a'
        return {'result':{'dataBase64':base64.b64encode(raw).decode()}}
    monkeypatch.setattr(core,'social_action',fetch)
    content=dialogue_input.from_inbox(row, partial(core.social_action, "media.incoming"))
    assert len(content.images)==1
    assert any('1 decoded QQ image' in note for note in content.notes)
    assert any('corrupt or in an unsupported' in note for note in content.notes)
    parts=vision.parts(content.text,content.images,audience=audience,cfg=cfg)
    assert vision.materialize([{'role':'user','content':parts}],cfg,audience)[0]['content'][-1]['type']=='image_url'


def test_qq_swatches_measure_actual_image_without_inventing_semantic_labels():
    image = Image.new('RGB',(144,64),(0,32,220))
    image.paste((190,21,120), (48,0,144,64))
    flat = io.BytesIO()
    image.save(flat,'PNG')
    assert vision._qq_palette(flat.getvalue()).endswith('#BE1578 (~67%), #0020DC (~33%).')
    gradient = Image.new('RGB',(64,64))
    gradient.putdata([(x*4,y*4,(x+y)*2) for y in range(64) for x in range(64)])
    complex_image = io.BytesIO()
    gradient.save(complex_image,'PNG')
    assert vision._qq_palette(complex_image.getvalue()) is None


def test_qq_large_history_does_not_block_reply_to_latest_picture(monkeypatch):
    from app.services import llm
    from app.services.context_policy import Budget
    from conftest import add_turn

    cfg = configured()
    cfg.update(contextWindow=32768, maxOutputTokens=4096)
    values = state.load()
    values['settings']['llm'] = cfg
    state.write_state(values)
    item = vision.store(png((1220,1168)))
    for index in range(20):
        add_turn(f"History question {index}. " + "过往对话。" * 90,
                 f"History reply {index}. " + "较早回复。" * 90)
    history_count = len(checkpoint.context_rows(limit=None))
    messages = prompt_projection.build_messages(values, 'Describe the latest picture.', source='qq', image_ids=[item['id']])
    assert estimate(messages) <= Budget.from_config(cfg).safe
    calls = []

    def stream(_cfg, request, **kwargs):
        calls.append(request)
        yield {'type':'text','delta':'A red picture.'}

    monkeypatch.setattr(llm, 'chat_stream', stream)
    # Reproduce a first request whose history maintenance has not produced a summary.
    monkeypatch.setattr(compress, 'maybe_compress', lambda *a, **k: None)
    from threading import Event
    complete = Event()
    complete.set()
    monkeypatch.setattr(compress, '_done', complete)
    gen, at = checkpoint.generation(), db.now_iso()
    checkpoint.begin_turn('Describe the latest picture.', gen, at)
    events = list(turn.react(messages, turn.mcp.ExtTools(), values, gen, at, source='qq'))
    assert calls and all(event['t'] != 'error' for event in events)
    assert any(part.get('type') == 'image_url' and part['image_url']['url'].startswith('data:image/jpeg;')
               for part in calls[0][-1]['content'])
    assert 'History question 0.' not in str(calls[0])
    assert 'History question 19.' not in str(calls[0])
    assert len(checkpoint.context_rows(limit=None)) >= history_count


@pytest.mark.parametrize("case", [
    "reasoning", "truncated", "wrong", "explanation", "reasoning-only",
    "missing", "failed", "error-envelope", "truncated-exact", "structured",
])
def test_probe_requires_complete_exact_visible_answer_even_with_reasoning(monkeypatch, case):
    cfg = {"url": "http://test.invalid", "model":"local-vision", "key":"fixture", "vision":False}
    monkeypatch.setattr(vision.secrets, "choice", lambda _: "3")
    calls = []

    async def respond(self, url, *, json, headers):
        calls.append(json["max_tokens"])
        assert "333333" not in json["messages"][0]["content"][0]["text"]
        # A reasoning model can consume the 128-token cap before its first visible digit.
        exhausted = case.startswith("truncated") or json["max_tokens"] < 185
        visible = {"wrong":"333334", "explanation":"The code is 333333", "structured":[{"text":"333333"}],
                   "reasoning-only":None, "truncated":""}.get(case, "333333")
        message = {"content":visible, "reasoning_content":"333333"}
        if case == "missing":
            del message["content"]
        if exhausted and case != "truncated-exact":
            message["content"] = ""
        choice = {"finish_reason":"length" if exhausted else "stop", "message":message}
        if case == "failed":
            choice["finish_reason"] = "error"
        payload = {"choices":[choice]}
        if case == "error-envelope":
            payload["error"] = {"message":"synthetic failure"}
        return httpx.Response(200, json=payload)

    monkeypatch.setattr(vision.httpx.AsyncClient, "post", respond)
    result = asyncio.run(vision.probe(cfg))
    assert len(calls) == 1 and calls[0] <= 1024
    assert result["ok"] == (case == "reasoning")
    assert vision.verified(cfg) == result["ok"]
    assert not vision.enabled(cfg)
    assert not vision.verified({**cfg,"model":"different"})
    assert not vision.verified({**cfg,"key":"rotated"})
