"""Pi HTTP → Python → Node NativeControl. The OS helper and provider are synthetic."""
import asyncio
import base64
import io
import json
from pathlib import Path
import shutil
import subprocess

import pytest
from PIL import Image

from app.api import chat, meeting
from app.core import db
from app.core.plugin_host import HostError
from test_local_computer_attention import local  # noqa: F401
from test_pi_window_delivery import _answer, _command, pi_window, FOLLOW_UP, OWNER, REQUEST  # noqa: F401


@pytest.fixture
def driver(local, pi_window, monkeypatch):
    png = io.BytesIO()
    Image.new("RGB", (320, 240), "cyan").save(png, "PNG")
    frame = base64.b64encode(png.getvalue()).decode()
    helper = Path(__file__).parent / "fixtures" / "window-evidence.mjs"
    proc = subprocess.Popen([shutil.which("node") or "node", str(helper)], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, text=True)
    events = []

    def send(method, params=None):
        fault = send.fault if "native.action" in events or method == "native.action" else None
        events.append(method)
        row = dict(method=method, params=params or {}, fault=fault, png=frame)
        proc.stdin.write(json.dumps(row) + "\n")
        proc.stdin.flush()
        reply = json.loads(proc.stdout.readline())
        if "error" in reply:
            raise HostError(reply["error"])
        if fault == "timeout" and method == "native.action":
            # The helper has already received the command. Lose its acknowledgement.
            raise HostError("Plugin host timed out")
        return reply["result"]

    monkeypatch.setattr(meeting, "runtime", local[0])
    monkeypatch.setattr(local[0].host, "request", send)
    send.fault = None
    try:
        yield send
    finally:
        proc.stdin.close()
        try:
            assert proc.wait(timeout=5) == 0
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)
            proc.stdout.close()


@pytest.mark.parametrize("fault,code", [
    ("partial", "FOCUS_CHANGED"), ("timeout", "NATIVE_TIMEOUT"), ("unknown", "NATIVE_UNAVAILABLE"),
    ("capture", None), ("review", "REVIEW_SEND"), ("none", None),
])
def test_actual_dispatcher_history_and_last_image_are_not_replayable(driver, pi_window, fault, code):
    driver.fault = fault

    def decide(last, images):
        if not last:
            return _command("computer_request", application="Test", permissions=["observe", "interact"],
                            view="status", releaseAtEnd=True)
        if last.get("active"):
            assert last["view"] == "status" and not images
            return _command("computer_action", version=last["version"], action="type",
                            text="SYNTHETIC-FIELD", after="overview")
        assert last.get("code") == code
        if fault == "none":
            assert last["executed"] and not last["verified"] and last["version"] == 3
            assert last["pixelsFollow"] and len(images) == 1
        else:
            assert not images and "version" not in last
        if fault == "capture":
            assert last["readback"] == "unavailable" and last["executed"] and not last["verified"]
        return "Checked."

    async def first_reply():
        response = chat.chat(chat.ChatIn(**OWNER, messageId="first", text=REQUEST))
        events = [json.loads(row.removeprefix("data: ")) async for row in response.body_iterator]
        assert not [e for e in events if e["t"] == "error"], events
        assert [e["text"] for e in events if e["t"] == "sentence"] == ["Checked."]
        final = events[-1]
        meeting.presentation(meeting.PresentationAckIn(**OWNER, runId=final["runId"],
            token=final["presentationToken"], generation=final["generation"], outcome="completed", text="Checked."))

    pi_window.decide_visual = decide
    asyncio.run(first_reply())
    assert driver("trace") == {"seen":["type"], "stopped":True}
    calls = len(pi_window.requests)
    pi_window.decide_visual = None
    pi_window.decide = lambda index, previous: _command("history_read") if index == 0 else "Read."
    assert asyncio.run(_answer(FOLLOW_UP)) == ["Read."]
    before, lookup = pi_window.requests[calls:]
    assert not before[1] and "computer_action" not in before[0] | lookup[0]
    step, = lookup[1]["recentDesktopSteps"]
    assert step["action"] == "type"
    assert step["state"] == {"none":"executed", "review":"handed_back"}.get(fault, "unconfirmed")
    assert lookup[1]["desktopHandoff"]["requiresCheck"] is (fault != "none")
    assert "SYNTHETIC-FIELD" not in str(lookup) and "private helper diagnostic" not in str(lookup)
    assert driver("trace") == {"seen":["type"], "stopped":True}
    for value in ("SYNTHETIC-FIELD", "recentDesktopSteps", "desktopHandoff", "private helper diagnostic"):
        assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE ?", (f"%{value}%",))
