"""Dictation-style cancellation of Pi non-chat completions."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread

import pytest

from app.services import llm


@pytest.fixture
def endpoint():
    seen = []
    arrived = Event()
    release = Event()
    slow_finished = Event()

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _reply(self, content):
            body = json.dumps(
                {"choices": [{"message": {"role": "assistant", "content": content}}]}
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["content-length"])))
            model = request["model"]
            seen.append((self.path, model))
            if model == "slow":
                arrived.set()
                try:
                    release.wait(timeout=20)
                    self._reply("slow done")
                except OSError:
                    pass
                finally:
                    slow_finished.set()
            else:
                self._reply("OK")

    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as http:
        server_thread = Thread(target=http.serve_forever, daemon=True)
        server_thread.start()
        try:
            yield {
                "config": {"url": f"http://127.0.0.1:{http.server_port}", "key": "test-key"},
                "seen": seen,
                "arrived": arrived,
                "release": release,
                "slow_finished": slow_finished,
            }
        finally:
            release.set()
            if arrived.is_set():
                slow_finished.wait(timeout=5)
            http.shutdown()
            server_thread.join(timeout=5)


def test_precancelled_completion_sends_no_request(endpoint):
    cancelled = Event()
    cancelled.set()
    with pytest.raises(llm.LlmError, match="^llm cancelled$"):
        llm.chat_completion(
            dict(endpoint["config"], model="never"),
            [{"role": "user", "content": "dictate"}],
            timeout=10,
            cancelled=cancelled.is_set,
        )
    assert endpoint["seen"] == []


def test_cancel_after_request_arrival_interrupts_slow_call_and_recovers(endpoint):
    cancel = Event()
    errors = []
    replies = []

    def call_slow():
        try:
            replies.append(
                llm.chat_completion(
                    dict(endpoint["config"], model="slow"),
                    [{"role": "user", "content": "slow dictation"}],
                    timeout=10,
                    cancelled=cancel.is_set,
                )
            )
        except llm.LlmError as exc:
            errors.append(exc)

    worker = Thread(target=call_slow, daemon=True)
    worker.start()
    try:
        assert endpoint["arrived"].wait(timeout=5), "slow request did not reach provider"
        cancel.set()
        # Cancellation must finish before the provider is allowed to reply.
        worker.join(timeout=5)
        assert not worker.is_alive(), "cancelled completion did not return promptly"
        assert replies == []
        assert len(errors) == 1 and isinstance(errors[0], llm.LlmError)
        assert str(errors[0]) == "llm cancelled"
        assert not endpoint["release"].is_set()

        endpoint["release"].set()
        assert endpoint["slow_finished"].wait(timeout=5)

        reply = llm.chat_completion(
            dict(endpoint["config"], model="normal"),
            [{"role": "user", "content": "next dictation"}],
            timeout=10,
            cancelled=lambda: False,
        )
        assert reply["content"] == "OK"
        assert [model for _, model in endpoint["seen"]] == ["slow", "normal"]
    finally:
        cancel.set()
        endpoint["release"].set()
        worker.join(timeout=5)
