"""Isolated first-meeting HTTP bridge for browser tests; never writes real data."""
import copy
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Lock
import json
import os
import sys
import tempfile
from pathlib import Path
import yaml
root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root))
request = json.loads(sys.stdin.readline())
directory = Path(request['directory'])
if not directory.name.startswith('momo-first-meeting-') or directory.resolve().parent != Path(tempfile.gettempdir()).resolve():
    raise ValueError('Expected an isolated test directory')
os.environ['MOMO_DATA_DIR'] = str(directory)
for key in ('MOMO_DESKTOP_TOKEN','MOMO_DESKTOP_NONCE','MOMO_WEB_ORIGIN'):
    os.environ.pop(key,None)
from app.services.channel_processing import process_channel
from app.core import state, db
from app.services import llm
from app.services import checkpoint
from app.main import app
from fastapi.testclient import TestClient
if not state.STATE_PATH.exists():
    original = copy.deepcopy(state.DEFAULT_STATE)
    if request.get('real'):
        fixture = os.environ.get('MOMO_BROWSER_LLM_CONFIG')
        if not fixture:
            raise ValueError('Real provider tests require explicit MOMO_BROWSER_LLM_CONFIG')
        original = state.normalize_state(yaml.safe_load(Path(fixture).read_text(encoding='utf-8')))
    original['settings']['extensions'] = []
    original['settings']['general'].update(lang=request.get('lang', 'zh'), chatLang='auto', textSpeed=100, sentenceSpeed=100, voiceInput=False)
    original['settings']['tts'] = {'url': '', 'key': '', 'voice': '', 'prompt': ''}
    if request.get('tts'):
        original['settings']['tts'] = {'url': 'https://voice.test', 'key': '', 'voice': 'test.wav', 'prompt': ''}
    if not request.get('real'):
        original['settings']['llm'] = {'url': 'https://preview.test', 'model': 'test', 'key': ''} if request.get('configured', True) else {'url': '', 'model': '', 'key': ''}
    if not request.get("pristine"):
        state.write_state(state.normalize_state(original))
    if request.get('legacy'):
        at=db.now_iso();gen=checkpoint.generation()
        checkpoint.begin_turn('旧对话',gen,at)
        checkpoint.append_sentence('欢迎回来。',gen,at)
        checkpoint.acknowledge(checkpoint.current_run(gen,at),'欢迎回来。',gen)
if not request.get('real'):
    from app.services import pi_transport
    pi_transport.callback_model = lambda: True
    if request.get('searchQuery') or request.get('writeNote') or request.get('intro'):
        # Keep real SQLite writes and Pi lexical search. A short-lived UI fixture
        # must not load an embedding model in a background thread at shutdown.
        from app.core import embed
        from app.services import memory
        embed.embed = lambda *a, **k: None
        memory.schedule_index = lambda: None
    def classify(*a, **k):
        if request.get('intro') and k.get('tools',[{}])[0].get('function',{}).get('name')=='intro_connection_check':
            return {'tool_calls':[{'function':{'name':'intro_connection_check','arguments':'{"ok":true}'}}]}
        text = a[1][-1]['content']
        if text == '模拟失败': raise llm.LlmError('simulated failure')
        name = text[2:] if text.startswith('叫我') else {'Call me Rain': 'Rain', 'ユウって呼んで': 'ユウ'}.get(text, '')
        action = 'name' if name else 'clarify' if text == '你猜' else 'skip'
        return {'tool_calls': [{'function': {'name': 'first_meeting_result', 'arguments': json.dumps({'action': action, 'name': name, 'quote': text if name else ''})}}]}
    def stream(*a, **k):
        messages = a[1]
        query = request.get('searchQuery')
        note = request.get('writeNote')
        if query or note:
            if not any(row['role'] == 'tool' for row in messages):
                name, args = ('memory_add', {'content': note}) if note else ('memory_search', {'query':query})
                yield {'type':'tool_calls', 'calls':[{'id':'notes','type':'function','function':{
                    'name': name, 'arguments': json.dumps(args)}}]}
            else:
                yield {'type':'text', 'delta':'周六见。'}
            return
        saved = next((r['content'] for r in db.query('SELECT content FROM memories')), '')
        text = ('小星，我记住啦。你现在想聊什么？' if saved else '没关系，我们先聊聊吧。')
        if request.get('intro'):
            if saved and request.get('greetingFailure'):
                raise llm.LlmError('llm timeout')
            language = state.section('general')['lang']
            text = {
                'zh': '你好呀，小星。' if saved else '那给我一个喜欢的昵称好吗？',
                'en': 'Nice to meet you, Rain.' if saved else 'A nickname is fine.',
                'ja': 'ユウ、よろしくね。' if saved else 'ニックネームでいいよ。',
            }[language]
        yield {'type': 'text', 'delta': text}
    llm.chat_completion = classify
    llm.chat_stream = stream

output = Lock()
renewed = Event()


def dispatch(message):
    packet = {"requestId": message.get("requestId")}
    try:
        if message["path"] == "/api/chat" and request.get("waitForHeartbeat"):
            if not renewed.wait(timeout=10):
                raise TimeoutError("Missing heartbeat during isolated reply")
        response = TestClient(app).request(message.get("method", "GET"), message["path"], json=message.get("body"))
        if message["path"] == "/api/meeting/heartbeat" and response.status_code == 200:
            renewed.set()
        packet.update(status=response.status_code, body=response.text,
                      contentType=response.headers.get("content-type", "application/json"),
                      headers={k: v for k, v in response.headers.items() if k == "x-momo-generation"})
    except Exception as error:
        # Route a failed test request without exposing any provider data.
        packet["failed"] = type(error).__name__
    with output:
        print(json.dumps(packet, ensure_ascii=False), flush=True)


from app.services.coordinator import runtime
from app.services.extend import configure
runtime.start(process_channel)
configure([])
try:
    # Chat can block on a real model longer than a lease. Let the browser
    # renew it through the same coordinator while the response is pending.
    with ThreadPoolExecutor(max_workers=1) as replies:
        def accept(message):
            if message["path"] == "/api/chat":
                replies.submit(dispatch, message)
            else:
                dispatch(message)

        accept(request)
        if os.environ.get("MOMO_ONBOARDING_BRIDGE") == "1":
            for line in sys.stdin:
                accept(json.loads(line))
finally:
    runtime.close()
    db.reset()
