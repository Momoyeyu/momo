"""The model speaks HTTP to Pi. Only the provider and the window are synthetic."""
import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from app.api import chat
from app.core import db, state
from app.services import checkpoint, coordinator, pi_transport
from test_local_computer_attention import local, _window_call

OWNER = {"clientId": "test-owner", "leaseId": "lease"}
REQUEST = "请帮我操作测试窗口。"
FOLLOW_UP = "只查一下刚才做了什么，不要再操作。"


def _command(name, **args):
    return name, args


def _open():
    return _command("computer_request", application="Test", permissions=["observe", "interact"], control="显示网格")


def _check(previous):
    return _command("computer_action", action="set_checked", checked=True, version=previous["version"])


def _status():
    return _command("computer_observe", view="status")


@pytest.fixture
def pi_window(local, monkeypatch):
    runtime, control, _, _, calls = local
    runtime.owner.update(OWNER)
    control.stop()
    calls.clear()
    runtime.schema()
    original = runtime.host.request
    lab = SimpleNamespace(actions=[], requests=[], summaries=[], errors=[], decide=None, decide_visual=None,
                          control=control, stopped=lambda: calls.count("native.stop"))

    def host(method, params=None):
        result = original(method, params)
        if method == "native.start":
            result.update(observationProtocol=1, controlProtocol=1)
        if method == "native.observe":
            view = params["command"]["view"]
            if view == "control":
                return dict(view=view, version=1, match="unique", enabled=True, role="AXCheckBox", checked=False)
            return dict(view=view, version=2, bounds=dict(x=0, y=0, width=640, height=480),
                        appFrontmost=True, windowFocused=True)
        if method == "native.action":
            action = params["command"]["action"]
            lab.actions.append(action)
            if action == "set_checked":
                return dict(executed=True, verified=True, checked=True)
            return dict(executed=True)
        return result

    def next_delta(packet):
        rows = packet["messages"]
        if rows[0]["content"].startswith("Summarize completed tool steps."):
            lab.summaries.append(rows)
            return {"content": "Window inspected."}
        tools = {tool["function"]["name"] for tool in packet.get("tools", [])}
        results = [row for row in rows if row["role"] == "tool"]
        previous = json.loads(results[-1]["content"]) if results else {}
        lab.requests.append((tools, previous))
        if lab.decide_visual is None:
            decision = lab.decide(len(results), previous)
        else:
            # The pixel policy sees exactly what crossed Pi's provider boundary.
            images = [part["image_url"]["url"] for row in rows if isinstance(row.get("content"), list)
                      for part in row["content"] if part.get("type") == "image_url"]
            decision = lab.decide_visual(previous, images)
        if isinstance(decision, str):
            return {"content": decision}
        name, args = decision
        assert name in tools
        call = _window_call(f"window-{len(results)}", name, **args)
        return {"tool_calls": [{"index": 0, **call}]}

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            try:
                delta = next_delta(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            except Exception as error:
                lab.errors.append(error)
                self.send_error(400)
                return
            choice = {"index": 0, "delta": {"role": "assistant", **delta},
                      "finish_reason": "tool_calls" if "tool_calls" in delta else "stop"}
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
                self.wfile.write(('data: '+json.dumps({"choices": [choice]})+'\n\ndata: [DONE]\n\n').encode())
            except (ConnectionResetError, BrokenPipeError):
                pass  # Cancellation can close the socket before the delayed response.

    monkeypatch.setattr(chat, "runtime", runtime)
    monkeypatch.setattr(coordinator, "runtime", runtime)
    monkeypatch.setattr(pi_transport, "callback_model", lambda: False)
    runtime.host.request = host
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
        worker = threading.Thread(target=server.serve_forever, args=(.05,), daemon=True)
        worker.start()
        try:
            cfg = state.load()
            cfg["settings"]["llm"].update(url=f"http://127.0.0.1:{server.server_port}", model="local", key="test",
                                          thinking=False, contextWindow=32768, maxOutputTokens=4096)
            state.write_state(cfg)
            yield lab
        finally:
            server.shutdown()
            worker.join(timeout=3)
    assert not lab.errors, lab.errors


async def _answer(text):
    response = chat.chat(chat.ChatIn(**OWNER, messageId="new", text=text, presentation={
        "avatarId": "momo-k1", "revision": "1", "expressionState": {"name": None, "intensity": 0},
    }))
    events = [json.loads(s.removeprefix("data: ")) async for s in response.body_iterator]
    assert not [e for e in events if e["t"] == "error"], events
    return [e["text"] for e in events if e["t"] == "sentence"]


def test_window_release_preserves_final_reply_without_compacting_short_receipts(pi_window):
    def decide(step, previous):
        if step == 0:
            return _open()
        if step == 1:
            return _check(previous)
        if step == 2:
            return _status()
        if step == 3:
            return _command("computer_release")
        return "Checked."

    pi_window.decide = decide
    assert asyncio.run(_answer(REQUEST)) == ["Checked."]
    assert pi_window.actions == ["set_checked"]
    assert len(pi_window.requests) == 5 and not pi_window.summaries
    assert pi_window.requests[2][1]["verified"] and pi_window.requests[2][1]["checked"]
    tools, release = pi_window.requests[-1]
    assert not release["active"] and "computer_action" not in tools
    assert pi_window.control.target is None


@pytest.mark.parametrize("boundary", ["bound", "set_checked", "type", "released"])
@pytest.mark.parametrize("order", ["stop-first", "stream-first", "together"])
def test_interrupt_before_first_sentence(pi_window, boundary, order):
    """A cancellation can arrive at any model boundary, including after release."""
    held, release = threading.Event(), threading.Event()

    def before_stop(step, previous):
        if step == 0:
            if boundary == "bound":
                return _command("computer_request", application="Test", permissions=["observe", "interact"])
            return _open()
        if boundary in ("set_checked", "released") and step == 1:
            return _check(previous)
        if boundary == "released" and step == 2:
            return _command("computer_release")
        if boundary == "type":
            if step == 1:
                return _status()
            if step == 2:
                return _command("computer_action", action="type", text="PRIVATE draft", version=previous["version"])
        held.set()
        assert release.wait(20)
        return "Unseen late response."

    async def interrupt():
        response = chat.chat(chat.ChatIn(**OWNER, messageId="old", text=REQUEST))
        stop = chat.InterruptIn(**OWNER, messageId="old", user=REQUEST)
        disconnect = asyncio.Event()
        sent = []

        async def receive():
            await disconnect.wait()
            return {"type": "http.disconnect"}

        async def send(packet):
            sent.append(packet)

        stream = asyncio.create_task(response({"type": "http", "asgi": {"spec_version": "2.4"}}, receive, send))
        try:
            assert await asyncio.to_thread(held.wait, 8), pi_window.errors
            if order != "stop-first":
                disconnect.set()
            if order == "stream-first":
                await asyncio.wait_for(stream, 5)
            assert (await asyncio.to_thread(chat.interrupt, stop)).status_code == 204
            disconnect.set()
            await asyncio.wait_for(stream, 5)
        finally:
            disconnect.set()
            release.set()
            if not stream.done():
                await asyncio.wait_for(stream, 5)
        assert not any(packet.get("body") for packet in sent)

    pi_window.decide = before_stop
    asyncio.run(interrupt())
    pi_window.decide = lambda step, previous: _command("history_read") if step == 0 else "Read."
    start = len(pi_window.requests)
    assert asyncio.run(_answer(FOLLOW_UP)) == ["Read."]
    first, lookup = pi_window.requests[start:]
    assert "computer_action" not in first[0] | lookup[0] and not first[1]
    assert pi_window.control.target is None and pi_window.stopped() == 1
    assert not db.query("SELECT 1 FROM messages WHERE text LIKE '%Unseen late%'")
    if boundary == "bound":
        assert not pi_window.actions and "lastDesktopInput" not in lookup[1]
        return
    action = "type" if boundary == "type" else "set_checked"
    assert pi_window.actions == [action]
    receipt = lookup[1]["lastDesktopInput"]
    assert set(receipt) <= {"action", "outcome", "checked", "notice"}
    assert receipt["action"] == action and "PRIVATE" not in str(receipt)
    if action == "set_checked":
        assert receipt["outcome"] == "verified" and receipt["checked"] is True
    else:
        assert receipt["outcome"] == "unconfirmed" and "checked" not in receipt


@pytest.mark.parametrize("released", [False, True])
@pytest.mark.parametrize("paused", [False, True])
@pytest.mark.parametrize("playback", [None, "rendered", "drained"])
def test_interrupt_after_generation_during_presentation(pi_window, local, monkeypatch, released, paused, playback):
    """Once the stream ends, the remaining interruption belongs to the displayed reply."""
    from app.api import meeting

    runtime = local[0]
    monkeypatch.setattr(meeting, "runtime", runtime)

    def script(step, previous):
        if step == 0:
            return _open()
        if step == 1:
            return _check(previous)
        if released and step == 2:
            return _command("computer_release")
        return "Already checked the requested control."

    async def generate():
        response = chat.chat(chat.ChatIn(**OWNER, messageId="completed", text=REQUEST))
        return [json.loads(s.removeprefix("data: ")) async for s in response.body_iterator]

    pi_window.decide = script
    events = asyncio.run(generate())
    assert events[-1]["t"] == "done" and runtime.active is None
    final = events[-1]
    visible = "Already checked"
    if paused:
        meeting.presentation(meeting.PresentationAckIn(**OWNER, runId=final["runId"], token=final["presentationToken"],
                                                      generation=final["generation"], outcome="stopped", text=visible))
    event_id = next(event["eventId"] for event in events if event["t"] == "sentence")
    lines = [{"eventId": event_id, "state": playback}] if playback else None
    response = chat.interrupt(chat.InterruptIn(**OWNER, runId=final["runId"], generation=final["generation"],
                                               user=REQUEST, assistant=visible, playback=lines))
    assert int(response.headers["x-momo-generation"]) == final["generation"] + 1
    assert runtime.presentation is None and not runtime.paused_presentations
    assert not runtime.interrupt_hold
    pi_window.decide = lambda step, previous: _command("history_read") if step == 0 else "Read."
    start = len(pi_window.requests)
    assert asyncio.run(_answer(FOLLOW_UP)) == ["Read."]
    first, lookup = pi_window.requests[start:]
    assert "computer_action" not in first[0] | lookup[0]
    assert pi_window.stopped() == 1 and not pi_window.control.target
    assert pi_window.actions == ["set_checked"]
    assert lookup[1]["lastDesktopInput"]["outcome"] == "verified"
    step, = lookup[1]["recentDesktopSteps"]
    assert step == {"seq":1, "action":"set_checked", "state":"verified", "executed":True, "checked":True}
    last = lookup[1]["messages"][-1]
    assert last["text"] == visible and last["interrupted"] is True
    assert last.get("playback") == playback
    assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE '%recentDesktopSteps%'")


@pytest.mark.parametrize("text", [REQUEST, ""])
def test_interrupt_settles_display_before_releasing_the_phone(local, monkeypatch, text):
    """Empty player text can accompany an image or a screen reaction."""
    runtime, control, _, _, calls = local
    monkeypatch.setattr(chat, "runtime", runtime)
    runtime.schema()
    runtime.owner.update(OWNER)
    generation = checkpoint.generation()
    row = runtime.enqueue("meeting", OWNER["clientId"], "image", text)
    rid = row["run_id"]
    runtime.prepare_local(OWNER["clientId"], OWNER["leaseId"])
    with runtime.run(rid, client=OWNER["clientId"], lease=OWNER["leaseId"]):
        checkpoint.begin_turn(text, generation, "at", run_id=rid)
        checkpoint.append_sentence("Seen. Unseen.", generation, "at")
        checkpoint.finish_turn(generation, "at")
        token = runtime.present(rid, generation)
        control.desktop_run = rid

    # Use a waiting virtual message. No external messages or network.
    monkeypatch.setattr("app.services.intro.restricted", lambda: False)
    waiting = runtime.enqueue("virtual", "fixture", "later", "Hello")
    assert waiting["status"] == "held_interrupt"
    releases = []
    original = runtime._release_held

    def release():
        releases.append((checkpoint.generation(), runtime.presentation, control.target))
        original()

    monkeypatch.setattr(runtime, "_release_held", release)
    req = chat.InterruptIn(**OWNER, runId=rid, generation=generation, user=text, assistant="Seen.")
    for _ in range(2):  # A repeated stop must only acknowledge the original effect.
        result = chat.interrupt(req)
        assert int(result.headers["x-momo-generation"]) == generation + 1
    assert calls.count("native.stop") == 1
    assert releases == [(generation + 1, None, None)]
    assert not runtime.interrupt_hold and token not in runtime.paused_presentations
    assert db.query("SELECT status FROM inbox WHERE id=?", (waiting["id"],))[0]["status"] == "queued"
    assert db.query("SELECT status FROM runs WHERE id=?", (rid,))[0]["status"] == "interrupted"
    assert checkpoint.live_messages()[-1]["text"] == "Seen."


def test_duplicate_early_stop_does_not_advance_generation_while_pi_is_unwinding(local, monkeypatch):
    """Before any caption, the client only has its local message identity."""
    runtime, control, _, _, calls = local
    runtime.owner.update(OWNER)
    monkeypatch.setattr(chat, "runtime", runtime)
    row = runtime.enqueue("meeting", OWNER["clientId"], "early", REQUEST)
    rid = row["run_id"]
    generation = checkpoint.generation()
    with runtime.run(rid, client=OWNER["clientId"], lease=OWNER["leaseId"]):
        assert checkpoint.begin_turn(REQUEST, generation, "at", run_id=rid)
        control.desktop_run = rid
        req = chat.InterruptIn(**OWNER, user=REQUEST, messageId="early")
        for _ in range(2):
            response = chat.interrupt(req)
            assert int(response.headers["x-momo-generation"]) == generation + 1
    assert calls.count("native.stop") == 1


def test_late_interrupt_does_not_cancel_replay_of_the_same_run(local, monkeypatch):
    runtime, control, _, _, calls = local
    runtime.owner.update(OWNER)
    monkeypatch.setattr(chat, "runtime", runtime)
    generation = checkpoint.generation()
    with runtime.run("r", client=OWNER["clientId"], lease=OWNER["leaseId"]):
        assert checkpoint.begin_turn(REQUEST, generation, "at", run_id="r")
        assert checkpoint.append_sentence("Visible.", generation, "at")
        checkpoint.finish_turn(generation, "at")
    assert checkpoint.acknowledge("r", "Visible.", generation)
    event = db.query("SELECT event_id FROM messages WHERE run_id='r' AND role='assistant'")[0]["event_id"]
    runtime.replay(OWNER["clientId"], OWNER["leaseId"], "r", event)
    token = runtime.presentation["token"]
    chat.interrupt(chat.InterruptIn(**OWNER, user=REQUEST, runId="r", generation=generation))
    assert runtime.presentation["token"] == token and checkpoint.generation() == generation
    assert control.target and "native.stop" not in calls


@pytest.mark.parametrize("boundary", ["headers", "subtitle", "done", "end"])
def test_disconnected_stream_releases_waiting_phone_work(local, monkeypatch, boundary):
    """Losing a stream must not leave the durable queue paused until the next input."""
    from starlette.requests import ClientDisconnect
    from app.services import delivery_ledger

    runtime = local[0]
    runtime.owner.update(OWNER)
    monkeypatch.setattr(chat, "runtime", runtime)
    monkeypatch.setattr("app.services.intro.restricted", lambda: False)
    generation = checkpoint.generation()

    def reply(*args, **kwargs):
        assert boundary != "headers"
        yield {"t": "sentence", "generation": generation, "text": "Seen."}

    monkeypatch.setattr(chat.turn, "run_turn", reply)
    response = chat.chat(chat.ChatIn(**OWNER, messageId="offline", text=REQUEST))
    waiting = runtime.enqueue("virtual", "local", "pending", "Next")
    assert waiting["status"] == "held_interrupt"

    async def receive():
        await asyncio.Event().wait()

    async def send(packet):
        if packet["type"] == "http.response.start":
            stage = "headers"
        elif not packet.get("body"):
            stage = "end"
        else:
            stage = json.loads(packet["body"].decode().removeprefix("data: "))["t"]
            if stage == "sentence":
                stage = "subtitle"
        if stage == boundary:
            raise OSError("Closed by client")

    with pytest.raises(ClientDisconnect):
        asyncio.run(response({"type":"http", "asgi":{"spec_version":"2.4"}}, receive, send))
    assert not runtime.presentation and not runtime.active and not runtime.interrupt_hold
    assert not runtime.queue and runtime.agenda.head is None
    assert delivery_ledger.incoming_for_run(response.run_id)["status"] == "interrupted"
    assert delivery_ledger.next_queued()["id"] == waiting["id"]
    assert checkpoint.generation() == generation


def test_disconnect_after_terminal_frame_leaves_the_display_receipt_live(local, monkeypatch):
    """A client can close its connection as soon as it has the whole body."""
    from app.services import delivery_ledger

    runtime, control = local[:2]
    runtime.owner.update(OWNER)
    monkeypatch.setattr(chat, "runtime", runtime)
    generation = checkpoint.generation()
    finished = asyncio.Event()

    def reply(*args, run_id, **kwargs):
        control.desktop_run = run_id
        yield {"t": "sentence", "generation": generation, "text": "Seen."}

    async def receive():
        await finished.wait()
        return {"type": "http.disconnect"}

    async def send(packet):
        if packet["type"] == "http.response.body" and not packet.get("more_body"):
            finished.set()

    monkeypatch.setattr(chat.turn, "run_turn", reply)
    response = chat.chat(chat.ChatIn(**OWNER, messageId="completed", text=REQUEST))
    asyncio.run(response({"type": "http", "asgi": {"spec_version": "2.3"}}, receive, send))
    assert finished.is_set() and not response.disconnected.is_set()
    assert runtime.presentation["runId"] == response.run_id
    assert control.target and not control.handed_back(response.run_id)
    assert delivery_ledger.incoming_for_run(response.run_id)["status"] == "generated"


def test_late_disconnect_does_not_release_a_new_reservation(local, monkeypatch):
    from app.services import delivery_ledger

    runtime = local[0]
    runtime.owner.update(OWNER)
    monkeypatch.setattr("app.services.intro.restricted", lambda: False)
    earlier = runtime.enqueue("meeting", OWNER["clientId"], "earlier", REQUEST)
    runtime.inbox_status(earlier["id"], "processing")
    replacement = runtime.enqueue("meeting", OWNER["clientId"], "next", REQUEST)
    runtime.prepare_local(OWNER["clientId"], OWNER["leaseId"])
    phone = runtime.enqueue("virtual", "local", "pending", "Next")
    runtime.abandon_local_stream(earlier["id"], earlier["run_id"])
    assert runtime.interrupt_hold
    assert delivery_ledger.incoming_for_run(phone["run_id"])["status"] == "held_interrupt"
    runtime.abandon_local_stream(replacement["id"], replacement["run_id"])
    assert not runtime.interrupt_hold
    assert delivery_ledger.next_queued()["id"] == phone["id"]


def test_interruption_between_admission_and_model_start_cannot_authorize_a_new_turn(pi_window, local, monkeypatch):
    """The stop may arrive while Python is setting up the request, before Pi starts."""
    runtime = local[0]
    original = runtime.inbox_status
    before = checkpoint.generation()
    pi_window.decide = lambda *_: "Too late."

    def interrupt_before_prompt(inbox_id, status, **kwargs):
        original(inbox_id, status, **kwargs)
        if status == "processing":
            chat.interrupt(chat.InterruptIn(**OWNER, user=REQUEST, messageId="new"))
            assert checkpoint.generation() == before + 1

    monkeypatch.setattr(runtime, "inbox_status", interrupt_before_prompt)
    assert asyncio.run(_answer(REQUEST)) == []
    assert not pi_window.requests and not runtime.presentation
    assert not db.query("SELECT 1 FROM messages WHERE text='Too late.'")
    assert db.query("SELECT status FROM inbox WHERE external_id='new'")[0]["status"] == "interrupted"


@pytest.mark.parametrize(("visible", "before_cleanup"), [
    ("", True),  # There is no presentation token to hold the phone before cleanup.
    ("", False),
    ("Seen.", False),  # A visible reply retains attention until its stream is retired.
])
def test_phone_admitted_between_disconnect_and_stop_keeps_both_receipts(local, monkeypatch, visible, before_cleanup):
    """A late display ACK can reconcile its own history without cancelling QQ."""
    from app.services import dialogue_history
    from app.services.run_context import current_run

    runtime, control, _, _, calls = local
    # The synthetic owner must match the client that selected the window.
    control.stop()
    runtime.owner.update(OWNER)
    control.start(1, 12, ["observe", "interact"], OWNER["clientId"], OWNER["leaseId"])
    calls.clear()
    monkeypatch.setattr(chat, "runtime", runtime)
    monkeypatch.setattr(coordinator, "runtime", runtime)
    monkeypatch.setattr("app.services.intro.restricted", lambda: False)
    generation = checkpoint.generation()
    row = runtime.enqueue("meeting", OWNER["clientId"], "original", REQUEST)
    rid = row["run_id"]
    runtime.prepare_local(OWNER["clientId"], OWNER["leaseId"])
    with runtime.run(rid, client=OWNER["clientId"], lease=OWNER["leaseId"]):
        runtime.inbox_status(row["id"], "processing")
        token = current_run.set(rid)
        try:
            assert checkpoint.begin_turn(REQUEST, generation, "first", run_id=rid)
            control.execute({"action":"observe"})
            control.execute({"action":"type", "text":"private draft"}, 1)
            if visible:
                checkpoint.append_sentence("Seen. Unseen.", generation, "first")
                runtime.present(rid, generation)
            chat._stop_desktop(rid)
            checkpoint.finish_turn(generation, "first")
        finally:
            current_run.reset(token)
    if not before_cleanup:
        runtime.abandon_local_stream(row["id"], rid)
    identity = {"runId": rid, "generation": generation} if visible else {"messageId": "original"}
    stop = chat.InterruptIn(**OWNER, user=REQUEST, assistant=visible, **identity)
    with runtime.run("phone", source="qq"):
        assert checkpoint.begin_turn("Phone", generation, "call", run_id="phone", source="qq")
        token = current_run.set("phone")
        try:
            assert not control.interrupted_input()
        finally:
            current_run.reset(token)
        for invalid in ({"assistant": "Never generated"}, {"generation": generation + 1},
                        {"runId": "phone"}, {"messageId": "wrong"}):
            chat.interrupt(stop.model_copy(update=invalid))
            assert checkpoint.latest_local_run(rid)
        for _ in range(2):
            reply = chat.interrupt(stop)
            assert int(reply.headers["x-momo-generation"]) == generation
        if before_cleanup:
            runtime.abandon_local_stream(row["id"], rid)
        assert runtime.active == "phone" and checkpoint.generation() == generation
        assert checkpoint.append_sentence("OK", generation, "call")
        checkpoint.finish_turn(generation, "call")
    assert calls.count("native.stop") == 1
    # A duplicate can arrive even after the phone's own reply has finished.
    assert int(chat.interrupt(stop).headers["x-momo-generation"]) == generation
    with runtime.run("next", client=OWNER["clientId"], lease=OWNER["leaseId"]):
        token = current_run.set("next")
        try:
            assert checkpoint.begin_turn(FOLLOW_UP, generation, "next", run_id="next")
            page = dialogue_history.read({})
            assert page["lastDesktopInput"]["outcome"] == "unconfirmed"
            assert "private draft" not in str(page) and "Unseen" not in str(page)
            assert [m["text"] for m in page["messages"]] == ([REQUEST, visible] if visible else [])
        finally:
            current_run.reset(token)


def test_late_caption_cannot_reclaim_presentation_after_stop(local, monkeypatch):
    runtime = local[0]
    runtime.owner.update(OWNER)
    monkeypatch.setattr(chat, "runtime", runtime)
    before = checkpoint.generation()

    def interrupted(*args, run_id, **kwargs):
        assert checkpoint.begin_turn(REQUEST, before, "at", run_id=run_id)
        assert checkpoint.append_sentence("Late.", before, "at")
        chat.interrupt(chat.InterruptIn(**OWNER, runId=run_id, generation=before, user=REQUEST))
        # The worker already produced this event, but it was not yet published.
        yield {"t":"sentence", "generation":before, "runId":run_id, "text":"Late."}

    monkeypatch.setattr(chat.turn, "run_turn", interrupted)
    assert asyncio.run(_answer(REQUEST)) == []
    assert not runtime.presentation and not runtime.interrupt_hold
    assert checkpoint.generation() == before + 1


def test_stop_owns_only_the_latest_local_presentation(local):
    runtime, control, _, _, calls = local
    runtime.schema()
    generation = checkpoint.generation()
    client = {"client":"owner", "lease":"lease"}
    with runtime.run("first", **client):
        token = runtime.present("first", generation)
    assert not runtime.owns_local_run("first")
    assert runtime.can_interrupt_local_reply("first")
    runtime.complete_presentation("owner", "lease", "first", token, generation, "stopped")
    assert runtime.can_interrupt_local_reply("first")
    with runtime.run("next", **client):
        assert not runtime.can_interrupt_local_reply("first")
        assert runtime.can_interrupt_local_reply("next")
        runtime.present("next", generation)
    assert not runtime.can_interrupt_local_reply("first")
    control.interrupt_desktop("first")
    assert not control.handed_back("first") and "native.stop" not in calls
    assert runtime.can_interrupt_local_reply("next")
    runtime.presentation["kind"] = "replay"
    assert not runtime.can_interrupt_local_reply("next")
    runtime.presentation.pop("kind")
    runtime.owner["leaseId"] = "replacement"
    assert not runtime.can_interrupt_local_reply("next")
