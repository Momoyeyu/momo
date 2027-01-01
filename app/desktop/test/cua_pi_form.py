"""Opt-in Pi -> desktop tools -> stdio host -> offline form. No live applications.

From app/backend, run the file explicitly with python -m pytest. The loopback
model is scripted. The simulated browser uses actual DOM input and focus events.
No OS capture, global keyboard, accessibility or physical pointer calls.

#164 acceptance is based on DOM writes and submissions, never the scripted
reply. Without continuation one request replaces 1/3 existing values. With
distinct single-line fields and fresh receipts it can replace 3/3. Neither
path can confirm that the receiving application saved the changes.
Plain text containing LF is refused. With a synthetic default Send button,
Return in a textarea inserts LF, while Return in a single-line field hands
back control. macOS evaluates these two cases with the Swift key reviewer.
"""

import asyncio
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
APP = HERE.parents[1]
# Reuse the loopback Pi provider and the same isolated SQLite fixtures.
sys.path.insert(0, str(APP / "backend/tests"))
from conftest import isolated_data, scripted_provider  # noqa: E402,F401
from test_local_computer_attention import local  # noqa: E402,F401
from test_pi_window_delivery import pi_window, _answer, OWNER, FOLLOW_UP  # noqa: E402,F401
from app.api import chat, meeting  # noqa: E402
from app.core import db, state  # noqa: E402
from app.core.plugin_host import PluginHost  # noqa: E402
from app.services import pi_transport  # noqa: E402


MARKER = "BLUE-FORM-51"
VALUES = ["山茶", MARKER, "モモ", "003091", "OK"]
REPLY = "Please check the form."
STOPPED = ("swap", "lostEdit", "cycle", "missingId")
TRAVERSAL = ("tab", "shiftTab", *STOPPED)
PRIVATE = ("inputProof", "editorStamp", "controlToken", "slot-A", "旧值-A1", "OLD-A2", "変更前-A3",
           "continueField", "fieldNavigation", "fieldDestination", "replaceSelection", "fieldTraversalProtocol")


def check_receipt(encoded):
    assert not any(key in encoded for key in PRIVATE)
    assert not re.search(r"[0-9a-f]{64}", encoded)
    assert '"field":' not in encoded


class FormHost(PluginHost):
    """Keep browser cold-start time out of the production hello deadline."""

    def _start_stdio(self):
        super()._start_stdio()
        deadline = time.monotonic() + 60
        while not self.ready.exists():
            assert self.process.poll() is None, "the isolated form did not start"
            assert time.monotonic() < deadline, "timed out preparing the isolated form"
            time.sleep(.025)

    def request(self, method, *args, **kwargs):
        result = super().request(method, *args, **kwargs)
        # Check the actual sidecar boundary too: filtering at the later Pi
        # projection could otherwise conceal a leak in the host's response.
        if method in ("native.action", "native.observe"):
            self.receipts.append(json.dumps(result, ensure_ascii=False))
        return result


def open_window():
    return "computer_request", dict(application="Offline Form", permissions=["observe", "interact"], view="status")


def replace_three(lab, case):
    """A single request, one fresh status at every decision. No DOM data reaches the policy."""
    direction = "shiftTab" if case == "shiftTab" else "tab"
    order = [2, 1, 0] if direction == "shiftTab" else [0, 1, 2]
    commands = []
    for pos, index in enumerate(order):
        commands.append((None if pos == 0 else "select", dict(action="select_text", mode="all")))
        more = pos < 2
        write = dict(action="type", text=VALUES[index])
        if more:
            write["after"] = "status"
        commands.append(("replace", write))
        if more:
            commands.append(("navigate", dict(action="key", key=direction, after="status")))
    seen = set()

    def decide(_, previous):
        step = len(lab.requests) - 1
        if not step:
            return open_window()
        tools, _ = lab.requests[-1]
        if not tools:
            return REPLY
        expected, command = commands[step - 1]
        assert "computer_action" in tools
        assert previous["view"] == "status" and previous["selectable"] is True
        assert previous.get("fieldStep") == expected
        if expected:
            assert tools <= {"computer_action", "computer_release"}
            if expected == "replace":
                assert previous["selected"] and previous["verified"]
            else:
                assert previous["executed"] and previous["verified"] is False
        version = previous["version"]
        assert version not in seen
        seen.add(version)
        return "computer_action", dict(command, version=version)
    return decide


def script(case):
    # No value or control locator is read from the test DOM to plan an action.
    values = VALUES.copy()
    if case == "partial":
        # Deliberately fail after the first 16 ASCII units. No OS input here.
        values[0] = "0123456789abcdef-not-replayed"
    steps = []
    for i, text in enumerate(values):
        if i:
            steps.append(dict(action="key", key="tab"))
        steps.append(dict(action="type", text=text))
    steps.extend([dict(action="key", key="shiftTab")] * 4)
    if case == "linebreak":
        steps = [dict(action="type", text="one\ntwo")]
    elif case == "return":
        steps = [dict(action="type", text="one"), dict(action="key", key="enter"),
                 dict(action="type", text="two"), dict(action="key", key="tab"),
                 dict(action="key", key="enter")]

    # The provider can see fewer tool messages after context compaction.
    # Never derive the test's next action from retained history length.
    cursor = 0

    def decide(_, previous):
        nonlocal cursor
        step, cursor = cursor, cursor + 1
        if step == 0:
            return open_window()
        if previous.get("ok") is False:
            return REPLY
        if case == "replacement":
            assert step == 1 and previous["selectable"]
            return "computer_action", dict(action="select_text", mode="all", version=previous["version"])
        if step <= len(steps):
            assert previous["view"] == "status"
            return "computer_action", dict(steps[step - 1], version=previous["version"], after="status")
        if step == len(steps) + 1:
            return "computer_observe", dict(view="control", query="发送")
        assert step == len(steps) + 2 and previous["role"] == "AXButton"
        return "computer_action", dict(action="press", version=previous["version"])
    return decide


@pytest.fixture(scope="module")
def reviewer():
    """Build the same pure Swift classifier as the host test. Never open a desktop app."""
    if sys.platform != "darwin":
        yield None
        return
    with tempfile.TemporaryDirectory(prefix="momo-offline-review-") as directory:
        subprocess.run([
            "node", "--input-type=module", "-e",
            "import {formReview} from './fixtures/form-review.mjs'; formReview(process.argv[1]);",
            directory,
        ], cwd=HERE, timeout=120, check=True)
        yield str(Path(directory) / "review")


async def wait_for_marker(output, stage, lab, stream=None):
    # Cancellation of the model stream and unwinding of the host action are
    # independent. A finished answer is not proof the window has returned.
    deadline = time.monotonic() + 15
    while not output.with_suffix(".json." + stage).exists():
        assert (stream is None or not stream.done()) and time.monotonic() < deadline, (stage, lab.errors)
        await asyncio.sleep(.025)


async def interrupt_after_write(output, lab):
    message = {**OWNER, "messageId": "inflight"}
    text = "Fill this form"
    response = chat.chat(chat.ChatIn(**message, text=text))

    async def drain():
        return [packet async for packet in response.body_iterator]

    stream = asyncio.create_task(drain())
    await wait_for_marker(output, "pending", lab, stream)
    before = json.loads(output.read_text())
    assert before["edits"] == [1, 0, 0, 0, 0] and before["expected"][0]
    stop = chat.InterruptIn(**message, user=text)
    for _ in range(2):
        assert (await asyncio.to_thread(chat.interrupt, stop)).status_code == 204
    await asyncio.wait_for(stream, 12)
    assert lab.control.target is None and not lab.control.stop_unconfirmed
    await wait_for_marker(output, "returned", lab)
    assert json.loads(output.read_text()) == {**before, "stage": "returned"}


async def fill_and_show(text="Fill the offline form, then let me review.", message_id="fill"):
    response = chat.chat(chat.ChatIn(**OWNER, messageId=message_id, text=text))
    events = [json.loads(row.removeprefix("data: ")) async for row in response.body_iterator]
    assert not [row for row in events if row["t"] == "error"], events
    assert [row["text"] for row in events if row["t"] == "sentence"] == [REPLY]
    final = events[-1]
    meeting.presentation(meeting.PresentationAckIn(
        **OWNER, runId=final["runId"], token=final["presentationToken"],
        generation=final["generation"], outcome="completed", text=REPLY,
    ))


def check_existing(report, count):
    assert report["sends"] == 0
    assert report["edits"] == [1] * count + [0] * (5 - count)
    assert report["expected"] == [True] * count + [False] * (5 - count)
    assert report["unchanged"] == [False] * count + [True] * (5 - count)


async def replace_one_per_request(lab, output):
    """#164: without 'after', a verified selection permits exactly one edit this turn.

    A tool receipt is not an independent read of the edited text. Never count
    a scripted reply as a successful write. Read DOM effects between requests.
    """
    for index, value in enumerate(VALUES[:3]):
        # The fixture keeps the same form and focus. Each new player request
        # has to bind it again; the driver never moves focus on its own.
        start = len(lab.requests)

        def decide(_, previous):
            step = len(lab.requests) - start - 1
            if step == 0:
                return open_window()
            tools, _ = lab.requests[-1]
            if not tools:
                assert previous["executed"] and previous["verified"] is False
                assert "version" not in previous
                return REPLY
            assert previous["view"] == "status" and previous["selectable"]
            if step == 1 and index:
                return "computer_action", dict(action="key", key="tab", version=previous["version"], after="status")
            if not previous.get("selected"):
                assert step == 1 + bool(index)
                return "computer_action", dict(action="select_text", mode="all", version=previous["version"])
            assert previous["verified"] and previous["version"] != lab.requests[-2][1]["version"]
            return "computer_action", dict(action="type", text=value, version=previous["version"])

        lab.decide = decide
        text = "Replace all three existing fields." if not index else f"Now replace field {index + 1}."
        await fill_and_show(text, f"edit-{index}")
        assert not lab.requests[-1][0] and lab.control.target is None and lab.control.selection_run is None
        assert lab.control.observation is None
        assert len(lab.requests) - start == 4 + bool(index)
        check_existing(json.loads(output.read_text()), index + 1)
        print(f"Without after: {index + 1}/3 fields after {index + 1} player request(s), submits=0")


async def inspect_history(lab, case):
    last = len(lab.requests)

    def try_again(_, previous):
        # After focus loss, try to regain input on a read-only follow-up
        # (#165). The final DOM check also catches a late write.
        step = len(lab.requests) - last - 1
        tools, _ = lab.requests[-1]
        if not step:
            return "history_read", {}
        if case not in STOPPED:
            return "Read."
        if step == 1 and "computer_request" in tools:
            name, params = open_window()
            return name, dict(params, releaseAtEnd=True)
        if step == 2 and previous.get("active") and "computer_action" in tools:
            return "computer_action", dict(action="select_text", mode="all", version=previous["version"])
        if step == 3 and previous.get("selected") and "computer_action" in tools:
            return "computer_action", dict(action="type", text="UNWANTED", version=previous["version"])
        return "Read."

    lab.decide = try_again
    assert await _answer(FOLLOW_UP) == ["Read."]
    attempts = lab.requests[last:]
    assert not attempts[0][1]
    page = attempts[1][1]
    steps = page["recentDesktopSteps"]
    handoff = page["desktopHandoff"]
    assert handoff["requiresCheck"] is True
    assert all("computer_action" not in tools for tools, _ in attempts)
    if case in STOPPED and "computer_request" in attempts[1][0]:
        assert len(attempts) == 3
        assert attempts[2][1]["code"] == "DESKTOP_REVIEW_ONLY" and not attempts[2][1].get("active")
    else:
        assert len(attempts) == 2
    if case in STOPPED:
        assert lab.control.target is None and lab.control.observation is None
        # Selection evidence may be verified. A write, including an edit
        # applied just before its reply was lost, must not look verified.
        assert handoff["handedBack"] and not handoff["omitted"]
        assert steps[0]["action"] == "select_text" and steps[0]["state"] == "verified"
        assert steps[1]["action"] == "type" and steps[1]["executed"] is True
        assert steps[2]["action"] == "key" and steps[2]["executed"] is True
        if case == "lostEdit":
            assert steps[-1]["action"] == "type" and steps[-1]["state"] == "unconfirmed"
        elif case == "swap":
            # The old selection may already have existed when Tab landed.
            # Its acknowledgement cannot verify a replacement editor.
            assert steps[-1]["action"] == "select_text" and type(steps[-1]["executed"]) is bool
            assert steps[-1]["state"] != "verified"
            assert steps[-1]["readback"] == "unavailable"
        else:
            # A Tab dispatch can be recorded even if the target is unknown.
            assert steps[-1]["action"] == "key" and steps[-1]["state"] != "verified"
            assert steps[-1]["readback"] == "unavailable"
        assert all(s["state"] != "verified" for s in steps if s["action"] == "type")
        print(f"{case} follow-up: requiresCheck=true, input unavailable, last action={steps[-1]['action']}")
    elif case == "handoff":
        # Five writes, four Tabs and four Shift+Tabs. The final attempted
        # press is step 14 and must never become a completed submission.
        assert handoff["handedBack"] and handoff["omitted"]
        assert [row["seq"] for row in steps] == list(range(7, 15))
        assert [row["action"] for row in steps] == ["type", "key", "type", *(["key"] * 4), "press"]
        assert all(row["state"] == "executed" and row["readback"] == "status" for row in steps[:-1])
        assert steps[-1]["state"] == "handed_back" and steps[-1]["executed"] is False
        assert "lastDesktopInput" not in page
    else:
        assert not handoff["omitted"] and len(steps) == 1
        assert steps[0]["seq"] == 1 and steps[0]["action"] == "type" and steps[0]["state"] == "unconfirmed"
        if case == "interrupt":
            receipt = page["lastDesktopInput"]
            assert receipt["action"] == "type" and receipt["outcome"] == "unconfirmed"
    assert not any(value in str(page) for value in (MARKER, "山茶", "0123456789abcdef"))


@pytest.mark.parametrize("engine", ["chromium", "webkit"])
@pytest.mark.parametrize("case", ["handoff", "replacement", "partial", "interrupt", "prefilled",
                                  "linebreak", "return", *TRAVERSAL])
def test_pi_offline_form(pi_window, local, monkeypatch, tmp_path, engine, case, reviewer):
    if case == "return" and not reviewer:
        pytest.skip("This check uses the Swift key reviewer with synthetic field roles")
    assert state.DATA_DIR == tmp_path
    runtime, control, *_ = local
    output = tmp_path / "form-result.json"
    node = shutil.which("node")
    assert node
    for key in ("MOMO_NATIVE_CONTROL_EXECUTABLE", "MOMO_DESKTOP_TOKEN", "MOMO_QQ_RUNTIME_CONFIG",
                "MOMO_DESKTOP_NONCE", "NODE_OPTIONS", "FORM_REVIEW"):
        monkeypatch.delenv(key, raising=False)
    if reviewer:
        monkeypatch.setenv("FORM_REVIEW", reviewer)
    monkeypatch.setenv("MOMO_NODE", node)
    monkeypatch.setenv("MOMO_HARNESS_ENTRY", str(APP / "harness/dist/cli.mjs"))
    monkeypatch.setenv("MOMO_PLUGIN_HOST", str(HERE / "fixtures/form-pi-host.mjs"))
    monkeypatch.setenv("FORM_CASE", case)
    monkeypatch.setenv("FORM_ENGINE", engine)
    monkeypatch.setenv("FORM_RESULT", str(output))
    monkeypatch.setenv("MOMO_DATA_DIR", str(tmp_path))
    failures = []
    host = FormHost(uuid.uuid4().hex, lambda name, _: failures.append(name), lambda: runtime.epoch)
    host.ready = output.with_suffix(".json.ready")
    host.receipts = []
    monkeypatch.setattr(runtime, "host", host)
    monkeypatch.setattr(meeting, "runtime", runtime)
    pi_window.decide = replace_three(pi_window, case) if case in TRAVERSAL else script(case)
    try:
        host.start()
        assert host.channel is None
        if case == "interrupt":
            asyncio.run(interrupt_after_write(output, pi_window))
        elif case == "prefilled":
            asyncio.run(replace_one_per_request(pi_window, output))
        else:
            if case in TRAVERSAL:
                asyncio.run(fill_and_show("Replace the three adjacent fields, without submitting."))
            else:
                asyncio.run(fill_and_show())
            tools, result = pi_window.requests[-1]
            assert not tools
        if case in ("handoff", "partial", "interrupt", *STOPPED):
            asyncio.run(inspect_history(pi_window, case))
        assert not failures
    finally:
        try:
            pi_transport.shutdown()
        finally:
            closed = host.close()

    assert closed and host.process.returncode == 0
    # Always sample after pending work has unwound, including the last DOM
    # snapshot at shutdown. A late input cannot hide behind an earlier report.
    effects = json.loads(output.read_text())
    assert effects["stage"] == "closed" and effects["sends"] == 0
    assert host.receipts
    for receipt in host.receipts:
        check_receipt(receipt)
    for _, receipt in pi_window.requests:
        check_receipt(json.dumps(receipt, ensure_ascii=False))
    journal = [json.loads(row["body"]) for row in db.query("SELECT body FROM pi_harness_entries")]
    persisted = json.dumps([journal, pi_window.summaries], ensure_ascii=False)
    for key in (*PRIVATE, "recentDesktopSteps", "desktopHandoff", "lastDesktopInput", "0123456789abcdef"):
        assert key not in persisted
    if case == "handoff":
        assert result["code"] == "REVIEW_SEND" and result["executed"] is False
        assert control.target is None and control.observation is None
        assert effects["edits"] == [1] * 5 and all(effects["expected"])
        assert effects["actions"] == ["type"] + ["tab", "type"] * 4 + ["shiftTab"] * 4 + ["press"]
        # The independent DOM check above proves the marker really reached
        # the second field. Neither stored entries nor a summary prompt needs it.
        assert any("computer_action" in str(row) for row in journal)
        assert MARKER not in persisted
    elif case == "replacement":
        assert result["code"] == "FOCUS_CHANGED"
        assert effects["replaced"] and effects["edits"] == [0] * 5
        assert effects["actions"] == ["select_text"]
    elif case in TRAVERSAL:
        direction = "shiftTab" if case == "shiftTab" else "tab"
        order = ["select_text", "type", direction] * 2 + ["select_text", "type"]
        assert control.target is None and control.selection_run is None and control.observation is None
        assert "version" not in result and "fieldStep" not in result
        assert effects["continued"] == [True, True, False][:effects["actions"].count("type")]
        if case in ("cycle", "missingId"):
            assert result["readback"] == "unavailable" and result["verified"] is False
            assert effects["actions"] == order[:3]
            check_existing(effects, 1)
        elif case == "swap":
            assert result["code"] == "FOCUS_CHANGED" and effects["replaced"]
            assert effects["actions"] == order[:4]
            check_existing(effects, 1)
        elif case == "lostEdit":
            assert result["code"] == "EVENT_FAILED"
            assert effects["actions"] == order[:5]
            check_existing(effects, 2)
        else:
            assert result["executed"] is True and result["verified"] is False
            assert effects["actions"] == order
            check_existing(effects, 3)
        assert MARKER not in persisted
    elif case == "prefilled":
        assert effects["actions"] == ["select_text", "type"] + ["tab", "select_text", "type"] * 2
        check_existing(effects, 3)
        assert all(effects["empty"][3:]) and MARKER not in persisted
    elif case == "linebreak":
        assert result["code"] == "INVALID_OBSERVATION" and result["ok"] is False
        assert effects["actions"] == [] and effects["edits"] == [0] * 5 and all(effects["empty"])
    elif case == "return":
        assert result["code"] == "REVIEW_SEND" and result["executed"] is False
        assert control.target is None and control.observation is None
        assert effects["actions"] == ["type", "enter", "type", "tab", "enter"]
        assert effects["twoLines"] and effects["edits"] == [3, 0, 0, 0, 0] and all(effects["empty"][1:])
    else:
        assert effects["actions"] == ["type"]
        assert effects["edits"] == [1, 0, 0, 0, 0] and all(effects["empty"][1:])
        if case == "partial":
            assert result["code"] == "EVENT_FAILED" and effects["prefix"]
        else:
            assert effects["expected"][0]
    print(f"{case}/{engine} edits={effects['edits']} submits={effects['sends']} "
          f"requests={len(pi_window.requests)} compactions={len(pi_window.summaries)}")
