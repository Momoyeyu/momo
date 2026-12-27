"""Public Realtime wire over loopback. Never open a provider account or read an actual window."""
import asyncio
import base64
import io
import json
import threading
import time
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
from PIL import Image
import pytest
from websockets.sync.server import serve

from app.main import app
from app.services import vision, llm, pi_transport
from app.core import state
from test_local_computer_attention import local, window


@pytest.fixture
def realtime():
    trace = SimpleNamespace(sessions=[], reply='OK', mode='simple', before_ready=None)

    def endpoint(connection):
        req = connection.request
        session = SimpleNamespace(url=urlsplit(req.path), auth=req.headers.get('Authorization'), rounds=[])
        trace.sessions.append(session)
        if trace.before_ready:
            trace.before_ready()
        connection.send(json.dumps({'type':'session.created', 'session':{'id':'fixture'}}))
        for data in connection:
            event = json.loads(data)
            if event['type'] == 'response.cancel':
                break
            response = event['response']
            session.rounds.append(response)
            handle = {'id':f'r{len(session.rounds)}', 'metadata':response['metadata']}
            connection.send(json.dumps({'type':'response.created', 'response':handle}))
            if trace.mode == 'error':
                connection.send(json.dumps({'type':'error','error':{'message':'NO_PRIVATE_BODY'}}))
                continue
            answer = trace.reply(response) if callable(trace.reply) else trace.reply
            item = ({'type':'message','role':'assistant','status':'completed',
                     'content':[{'type':'output_text','text':answer}]}
                    if isinstance(answer,str) else answer)
            connection.send(json.dumps({'type':'response.done','response':{
                **handle,'status':'completed','output':[item],
                'usage':{'input_tokens':12,'output_tokens':3,'total_tokens':15},
            }}))

    with serve(endpoint,'127.0.0.1',0,compression=None,close_timeout=1,max_size=8*1024*1024) as server:
        task = threading.Thread(target=server.serve_forever, daemon=True)
        task.start()
        trace.config = dict(url=f'http://127.0.0.1:{server.socket.getsockname()[1]}/gateway/v1/realtime/',
                            key='TEST_ONLY_TOKEN', model='example-model', thinking=False)
        try:
            yield trace
        finally:
            server.shutdown()
            task.join(timeout=3)


def test_realtime_probes_use_the_actual_model_and_only_the_visual_challenge(realtime, monkeypatch):
    reply = TestClient(app).post('/api/probe/llm',json=realtime.config)
    assert reply.json()['ok'], reply.text
    assert 'TEST_ONLY_TOKEN' not in reply.text
    expected = '379426'
    digits = iter(expected*2)
    monkeypatch.setattr(vision,'secrets',SimpleNamespace(choice=lambda _:next(digits)))
    assert not asyncio.run(vision.probe(realtime.config))['ok']
    assert not vision.verified(realtime.config)
    realtime.reply=expected
    assert asyncio.run(vision.probe(realtime.config))['ok']
    assert vision.verified(realtime.config)
    assert len(realtime.sessions) == 3
    for index, session in enumerate(realtime.sessions):
        assert session.url.path == '/gateway/v1/realtime'
        assert parse_qs(session.url.query) == {'model':['example-model']}
        assert session.auth == 'Bearer TEST_ONLY_TOKEN' and len(session.rounds) == 1
        turn = session.rounds[0]
        assert not turn['tools'] and turn['conversation'] == 'none' and turn['output_modalities'] == ['text']
        assert 'input_audio' not in str(turn)
        if index:
            picture=turn['input'][-1]['content'][-1]
            assert picture['type']=='input_image'
            with Image.open(io.BytesIO(base64.b64decode(picture['image_url'].split(',')[1]))) as image:
                assert image.size == (360,100)


def test_offline_one_shot_does_not_retry_an_error_or_leak_diagnostics(realtime):
    usage={}
    result = llm.chat_completion(realtime.config,[{'role':'user','content':'hello'}],usage_out=usage)
    assert result['content']=='OK' and usage['total_tokens']==15
    realtime.mode='error'
    probe = TestClient(app).post('/api/probe/llm',json=realtime.config)
    assert not probe.json()['ok']
    assert 'TEST_ONLY_TOKEN' not in probe.text and 'NO_PRIVATE_BODY' not in probe.text
    assert len(realtime.sessions) == 2
    assert len(realtime.sessions[-1].rounds) == 1


def test_model_is_required_and_unsupported_thinking_does_not_fall_back_to_http(realtime):
    for changes in [{'model':''},{'thinking':True}]:
        response=TestClient(app).post('/api/probe/llm',json={**realtime.config,**changes})
        assert not response.json()['ok']
    assert not realtime.sessions


def test_cancelling_a_probe_also_cancels_the_pending_pi_request(monkeypatch):
    started = threading.Event()
    stopped = threading.Event()

    def complete(*args, cancelled=None, **kwargs):
        started.set()
        if cancelled is None:
            return {}
        while not cancelled():
            if stopped.wait(.01):
                return {}
        stopped.set()
        raise llm.LlmError('llm cancelled')

    async def exercise():
        monkeypatch.setattr(pi_transport, 'complete', complete)
        task = asyncio.create_task(llm.realtime_probe(
            {'url':'http://127.0.0.1:1/v1/realtime'}, {'max_tokens':12}, 30))
        try:
            assert await asyncio.to_thread(started.wait, 3)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert await asyncio.to_thread(stopped.wait, 2)
        finally:
            stopped.set()

    asyncio.run(exercise())


@pytest.mark.parametrize('withdraw', [None, 'new-visit', 'timer-expired'])
def test_screen_reaction_checks_the_same_visit_after_connecting(window, local, realtime, monkeypatch, withdraw):
    from app.services import computer_tools, observation as frames, turn
    from app.services.run_context import current_run

    window.native.stop()
    cfg = state.load()
    cfg['settings']['llm'].update({**realtime.config, 'vision':True})
    state.write_state(cfg)
    monkeypatch.setattr(pi_transport, 'callback_model', lambda:False)
    screen = local[2]
    raw = io.BytesIO()
    Image.new('RGB', (32, 32), 'red').save(raw, 'PNG')
    monkeypatch.setattr(screen, 'gate', lambda:{})
    monkeypatch.setattr(screen, 'validate_frame', lambda:None)
    screen.frame, screen.last, screen.source, screen.observed = raw.getvalue(), time.monotonic(), 'screen', 'now'
    screen.observing = screen.proactive = screen.reactions = True
    screen.analyses = 0
    observation = screen.stage_reaction(screen.generation)
    assert computer_tools.observation_budget()

    def new_visit():
        # No turn abort. Only the frame's original grant becomes invalid.
        with screen.lock:
            screen.generation += 1

    if withdraw == 'new-visit':
        realtime.before_ready = new_visit
    elif withdraw == 'timer-expired':
        owner = current_run.get()
        realtime.before_ready = lambda: frames.discard(owner)
    events = list(turn.run_turn('', run_id=current_run.get(), observation=observation))
    session, = realtime.sessions
    assert not computer_tools.observation_budget()
    if withdraw:
        assert session.rounds == []
        assert not any(event['t'] == 'sentence' for event in events)
    else:
        request, = session.rounds
        assert [part['type'] for row in request['input'] for part in row.get('content', [])
                if part['type'] == 'input_image'] == ['input_image']
        assert [event['text'] for event in events if event['t']=='sentence'] == ['OK']


def test_actual_pi_turn_uses_one_socket_and_one_authorized_window_image(window, local, realtime, monkeypatch):
    from app.services import turn
    from app.services.run_context import current_run
    window.native.stop()
    window.calls.clear()
    core = local[0]
    initial = state.load()
    initial['settings']['llm'].update({**realtime.config, 'vision':True})
    state.write_state(initial)
    original = core.host.request

    def host(method, params=None):
        result = original(method, params)
        if method == 'native.start':
            result['observationProtocol']=1
        return result

    monkeypatch.setattr(core.host,'request',host)
    monkeypatch.setattr(pi_transport,'callback_model',lambda:False)

    def reply(request):
        receipts = [row for row in request['input'] if row['type']=='function_call_output']
        if not receipts:
            name, args = 'computer_request', dict(application='Test', permissions=['observe'], view='overview')
        elif len(receipts)==1:
            name, args = 'computer_release', {}
        else:
            return 'Done.'
        return {'type':'function_call','name':name,'call_id':'step'+str(len(receipts)),
                'status':'completed','arguments':json.dumps(args)}

    realtime.reply=reply
    events = list(turn.run_turn('Inspect the approved test window only.',run_id=current_run.get()))
    assert not any(e['t']=='error' for e in events), events
    assert [e['text'] for e in events if e['t']=='sentence'] == ['Done.']
    assert len(realtime.sessions)==1
    requests = realtime.sessions[0].rounds
    assert len(requests)==3
    assert [sum(part['type']=='input_image' for row in request['input'] for part in row.get('content',[]))
            for request in requests] == [0,1,0]
    assert all(not any(t['name']=='computer_action' for t in request['tools']) for request in requests)
    assert all(r['conversation']=='none' for r in requests)
    assert all('input_audio' not in str(r) and 'TEST_ONLY_TOKEN' not in str(r) for r in requests)
    assert not window.native.target
    assert window.calls == ['native.targets','native.start',{'action':'observe','view':'overview'},'native.stop']
