"""Non-chat model calls share Pi transport, preserving their JSON-only API."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from threading import Thread

import pytest
from app.services import llm


@pytest.fixture
def endpoint():
    seen=[]
    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request=json.loads(self.rfile.read(int(self.headers['content-length'])))
            seen.append((self.path, self.headers.get('Authorization'), request))
            model=request['model']
            self.send_response(401 if model=='denied' else 200)
            self.send_header('Content-Type','application/json')
            self.end_headers()
            if model=='denied':
                self.wfile.write(b'{"error":{"message":"never leak provider body"}}')
            elif model=='invalid':
                self.wfile.write(b'{"choices":[]}')
            else:
                reply={'role':'assistant','content':'OK','reasoning_content':'private test thought'}
                if model=='probe':
                    reply['tool_calls']=[{'id':'one','type':'function','function':{'name':'check','arguments':'{"ok":true}'}}]
                self.wfile.write(json.dumps({'choices':[{'message':reply}],'usage':{'prompt_tokens':123,'completion_tokens':4}}).encode())
    with ThreadingHTTPServer(('127.0.0.1',0),Provider) as http:
        thread=Thread(target=http.serve_forever,daemon=True)
        thread.start()
        try:
            yield {'url': f'http://127.0.0.1:{http.server_port}', 'key':'test-key'},seen
        finally:
            http.shutdown()
            thread.join()


def test_background_summary_prohibits_execution_and_preserves_raw_usage(endpoint):
    config,seen=endpoint
    tools=[{'type':'function','function':{'name':'check','parameters':{'type':'object'}}}]
    usage={}
    reply=llm.chat_completion(dict(config,model='summary'),[{'role':'user','content':'Evidence'}],
                              tools,usage,tool_choice='none',skip_reasoning=True)
    assert reply=={'role':'assistant','content':'OK'}
    assert usage=={'prompt_tokens':123,'completion_tokens':4}
    path,auth,payload=seen.pop()
    assert (path,auth)==('/v1/chat/completions','Bearer test-key')
    assert payload['stream'] is False and 'stream_options' not in payload
    assert payload['tool_choice']=='none' and payload['tools']==tools


def test_connection_probe_returns_proposed_call_without_dispatch(endpoint):
    config,seen=endpoint
    tools=[{'type':'function','function':{'name':'check','parameters':{'type':'object'}}}]
    reasoning={}
    reply=llm.chat_completion(dict(config,model='probe',key=''),[],tools,reasoning_out=reasoning)
    assert len(seen)==1 and seen[0][1] is None
    assert reply['tool_calls'][0]['function']['name']=='check'
    assert 'reasoning_content' not in reply and reasoning=={'reasoning_content':'private test thought'}


@pytest.mark.parametrize(('model','error'), [('invalid','bad llm response'),('denied','http 401')])
def test_provider_errors_return_safe_categories_without_raw_bodies(endpoint,model,error):
    config,seen=endpoint
    with pytest.raises(llm.LlmError) as exc:
        llm.chat_completion(dict(config,model=model),[])
    assert str(exc.value)==error
    assert len(seen)==1
