"""Run the game turn over HTTP and the packaged Pi protocol with only synthetic input."""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from app.core import state
from app.services import llm
from app.services import checkpoint, turn


def test_game_tool_roundtrip_over_the_real_pi_provider(monkeypatch):
    from app.services import pi_transport

    inputs = []

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers['content-length'])))
            inputs.append((self.path, request))
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            if len(inputs) == 1:
                delta = {'tool_calls': [{'index': 0, 'id': 'clock-023', 'type': 'function',
                                        'function': {'name': 'common_time', 'arguments': '{}'}}]}
                reason = 'tool_calls'
            else:
                delta = {'content': '游戏回合结束。'}
                reason = 'stop'
            for event in [{'index': 0, 'delta': delta, 'finish_reason': None},
                          {'index': 0, 'delta': {}, 'finish_reason': reason}]:
                body = {'id': 'session-fixture', 'object': 'chat.completion.chunk', 'model': 'fixture',
                        'created': 1, 'choices': [event]}
                self.wfile.write(('data: ' + json.dumps(body) + '\n\n').encode())
            self.wfile.write(b'data: [DONE]\n\n')

    server = ThreadingHTTPServer(('127.0.0.1', 0), Provider)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        cfg = state.load()
        cfg['settings']['llm'].update(model='fixture', url=f'http://127.0.0.1:{server.server_port}',
                                      key='local-test-key')
        monkeypatch.setattr(turn, 'load_state', lambda: cfg)
        monkeypatch.setattr(pi_transport, 'callback_model', lambda: False)

        def forbidden(*_args, **_kwargs):
            raise AssertionError('The game turn bypassed the Pi provider')

        monkeypatch.setattr(llm, 'chat_stream', forbidden)
        events = list(turn.run_turn('请查看本机时间。', run_id='pi-http-contract'))
        assert all(event['t'] != 'error' for event in events), events
        assert [event['text'] for event in events if event['t'] == 'sentence'] == ['游戏回合结束。']
        assert [path for path, _ in inputs] == ['/v1/chat/completions'] * 2
        tools = {tool['function']['name'] for tool in inputs[0][1]['tools']}
        assert {'history_read', 'common_time', 'memory_search'} <= tools
        assert not tools.intersection({'bash', 'edit', 'write', 'powershell'})
        result, = [msg for msg in inputs[1][1]['messages'] if msg['role'] == 'tool']
        assert result['tool_call_id'] == 'clock-023'
        assert 'local_24h' in result['content']
        sentence = next(event for event in events if event['t'] == 'sentence')
        assert checkpoint.acknowledge(sentence['runId'], sentence['text'], sentence['generation'])
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_forget_during_real_qq_stream_suppresses_late_message(monkeypatch):
    from app.services import memory, pi_transport
    from app.core import db

    started, release = threading.Event(), threading.Event()
    seen, replies = [], []

    class SlowProvider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            seen.append(json.loads(self.rfile.read(int(self.headers['content-length']))))
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            started.set()
            if release.wait(10):
                event = {'choices': [{'index': 0, 'delta': {'content': 'Late sentence.'}, 'finish_reason': 'stop'}]}
                try:
                    self.wfile.write(('data: ' + json.dumps(event) + '\n\ndata: [DONE]\n\n').encode())
                except (BrokenPipeError, ConnectionResetError):
                    pass  # The abort can reach the socket before the held delta.

    memory_id = memory.add_memory('Synthetic temporary memory.')['id']
    server = ThreadingHTTPServer(('127.0.0.1', 0), SlowProvider)
    service = threading.Thread(target=server.serve_forever, daemon=True)
    cfg = state.load()
    cfg['settings']['llm'].update(model='fixture', url=f'http://127.0.0.1:{server.server_port}')
    monkeypatch.setattr(turn, 'load_state', lambda: cfg)
    monkeypatch.setattr(pi_transport, 'callback_model', lambda: False)
    worker = threading.Thread(target=lambda: replies.extend(turn.run_turn(
        'Respond.', run_id='forget-race', source='qq', audience='owner')))
    service.start()
    worker.start()
    try:
        assert started.wait(8)
        memory.delete_memory(memory_id)
        release.set()
        worker.join(8)
        assert not worker.is_alive()
        assert not [event for event in replies if event['t'] == 'sentence'], replies
        assert len(seen) == 1
        assert db.query("SELECT revoked FROM pi_harness_sessions WHERE run_id='forget-race'")[0]['revoked'] == 1
        assert not db.query("SELECT 1 FROM messages WHERE run_id='forget-race' AND role='assistant'")
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        service.join(3)
        worker.join(3)
