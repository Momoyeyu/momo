"""Real HTTP/stdio cancel races must not convert an interrupted QQ turn to a reply."""
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from app.core import state
from app.services import checkpoint, pi_transport, turn


@pytest.mark.parametrize("withdraw", ["reset_generation", "process_exit"])
def test_qq_stops_before_a_delayed_provider_tool_call(monkeypatch, withdraw):
    requested = threading.Event()
    resume = threading.Event()
    calls = []
    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def do_POST(self):
            self.rfile.read(int(self.headers['Content-Length']))
            self.send_response(200)
            self.send_header("Content-Type","text/event-stream")
            self.end_headers()
            requested.set()
            if resume.wait(4):
                delta = {"tool_calls":[{"index":0, "id":"late", "type":"function",
                                        "function":{"name":"common_time","arguments":"{}"}}]}
                for piece in [{"delta":delta,"finish_reason":None},{"delta":{},"finish_reason":"tool_calls"}]:
                    try:
                        self.wfile.write(("data: "+json.dumps({"choices":[{"index":0,**piece}]})+"\n\n").encode())
                    except OSError:
                        return
                try:
                    self.wfile.write(b"data: [DONE]\n\n")
                except OSError:
                    pass

    cfg=state.load()
    server=ThreadingHTTPServer(("127.0.0.1",0),Provider)
    worker=threading.Thread(target=server.serve_forever,daemon=True)
    worker.start()
    try:
        cfg['settings']['llm'].update(model='fixture',url=f'http://127.0.0.1:{server.server_port}',key='local')
        monkeypatch.setattr(turn,'load_state',lambda:cfg)
        monkeypatch.setattr(turn,'run_call',lambda *args,**kwargs:calls.append(args))
        events=[]
        job=threading.Thread(target=lambda:events.extend(turn.run_turn("synthetic",source="qq",run_id="cancel-pi")))
        job.start()
        try:
            assert requested.wait(4), events
            if withdraw == "reset_generation":
                checkpoint.interrupt_turn("", "")
            else:
                pi_transport.shutdown()
            job.join(timeout=2)
            assert not job.is_alive(), "A stopped turn waited for the provider"
        finally:
            resume.set()
            job.join(timeout=3)
        assert calls == []
        assert not any(event['t']=='sentence' for event in events)
        if withdraw == "process_exit":
            assert [event['t'] for event in events]==['error']
    finally:
        resume.set()
        server.shutdown()
        server.server_close()
        worker.join()
