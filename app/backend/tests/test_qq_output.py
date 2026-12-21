import pytest

from app.services import llm
from app.services import checkpoint, turn
from app.services.coordinator import runtime


def test_qq_publishes_only_the_settled_reply(monkeypatch):
    from app.core.reply_boundaries import MARKER
    requests, drafts, pending = [], [], []
    internal = '我先看看收藏。不能乱发嘛。'
    final = f'发给你啦！{MARKER}你喜欢吗？'

    def provider(cfg, messages, **kwargs):
        requests.append(messages)
        if len(requests) == 1:
            yield {'type':'text', 'delta':internal[:6]}
            yield {'type':'text', 'delta':internal[6:]}
            pending.extend(m['text'] for m in checkpoint.live_messages() if m['role']=='assistant')
            yield {'type':'tool_calls', 'calls':[{'type':'function','id':'clock','function':{'name':'common_time','arguments':'{}'}}]}
        else:
            kwargs['reasoning_out']['reasoning_content'] = 'PRIVATE STRUCTURED THOUGHT'
            yield {'type':'text', 'delta':'<thi'}
            yield {'type':'text', 'delta':'nk>PRIVATE inline thought</think>\n' + final}

    monkeypatch.setattr(llm, 'chat_stream', provider)
    monkeypatch.setattr(runtime, 'set_phone_draft', lambda _rid, _idx, text, _phase: drafts.append(text))
    events = list(turn.run_turn('给我看看吧', source='qq'))
    spoken = [e for e in events if e['t']=='sentence']
    assert [e['text'] for e in spoken] == ['发给你啦！','你喜欢吗？']
    assert spoken[1].get('startsSegment')
    assert pending == []
    assert drafts and all(text in final for text in drafts)
    assert any(row.get('content') == internal and row.get('tool_calls') for row in requests[1])
    assert not any('PRIVATE' in m['text'] or internal in m['text'] for m in checkpoint.live_messages())


@pytest.mark.parametrize('raw,visible', [
    ('<think>internal</think>final', 'final'),
    ('\n<THINK>内层<analysis>secret</analysis></THINK> \n<analysis>again</analysis> answer', 'answer'),
    ('<think>unclosed', ''),
    ('好。<think>internal</think>回头见。', '好。回头见。'),
    ('OK <Analysis>intermediate</Analysis>done', 'OK done'),
    ('OK<analysis>do not send', 'OK'),
    ('<think>draft</think>Hi! <think>internal</think>', 'Hi!'),
    ('not settled</think>tail', ''),
    ('<think>private <analysis>nested</analysis>private</think>done', 'done'),
    ('<analysis>draft</analysis>示例「<think>」。', '示例「<think>」。'),
    ('<analysis>wrong</think>tail', ''),
    ('引用示例：`<think>`。', '引用示例：`<think>`。'),
])
def test_qq_private_prefix(raw,visible):
    from app.services.qq_output import recipient_text
    assert recipient_text(raw) == visible


@pytest.mark.parametrize('ending', ['truncated', 'disconnected', 'provider_error', 'aborted'])
def test_qq_does_not_publish_a_provisional_http_reply(ending, monkeypatch):
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from app.core import state

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers['Content-Length']))
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.end_headers()
            def write(delta, reason=None):
                self.wfile.write(('data: ' + json.dumps({'choices':[{'index':0,'delta':delta,'finish_reason':reason}]}) + '\n\n').encode())
            write({'role':'assistant','reasoning_content':'hidden','content':'Private intermediate sentence. Not final.'})
            if ending == 'truncated':
                write({}, 'length')
            elif ending == 'aborted':
                write({}, 'content_filter')
            elif ending == 'provider_error':
                self.wfile.write(b'data: {"error":{"message":"mock provider failure"}}\n\n')
            if ending != 'disconnected':
                self.wfile.write(b'data: [DONE]\n\n')

    with ThreadingHTTPServer(('127.0.0.1', 0), Provider) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        cfg = state.load()
        cfg['settings']['llm'].update(url=f'http://127.0.0.1:{server.server_port}',model='fixture',key='',thinking=False)
        monkeypatch.setattr(turn, 'load_state', lambda:cfg)
        drafts = []
        monkeypatch.setattr(runtime, 'set_phone_draft', lambda *args:drafts.append(args))
        try:
            events = list(turn.run_turn('Synthetic image message.', source='qq'))
        finally:
            server.shutdown()
            worker.join(2)
    assert not [e for e in events if e['t']=='sentence']
    assert not drafts
    assert not [m for m in checkpoint.live_messages() if m['role']=='assistant']
