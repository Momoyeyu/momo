"""#165. A native action and its required independent status check have different receipts.

On 4163eaf a focus change during the check closed the binding. The following
history_read still reported the second selection as verified (even for a
no-op selection), or a Tab cycle as an ordinary completed dispatch.
"""
import pytest

from app.api import meeting
from app.core.plugin_host import HostError
from test_local_computer_attention import local, window  # noqa: F401
from test_pi_window_delivery import _command, pi_window  # noqa: F401
from test_window_field_traversal import fields  # noqa: F401
from test_window_resume import _reply, _request

# The first four actions have a required read of the next field state.
# The final input is deliberately terminal and has no requested readback.
FIELDS = (
    {"action": "select_text", "mode": "all"},
    {"action": "type", "text": "SYNTHETIC-A", "after": "status"},
    {"action": "key", "key": "tab", "after": "status"},
    {"action": "select_text", "mode": "all"},
    {"action": "type", "text": "SYNTHETIC-B"},
)
STATES = ("replace", "navigate", "select", "replace")


def _edit(lab, runtime, monkeypatch, *, fail_at=None, cause=None, changed=False):
    """Use the real chat API and Pi loop with a synthetic host and HTTP provider."""
    monkeypatch.setattr(meeting, "runtime", runtime)
    host = runtime.host
    original = host.request
    end = fail_at or len(FIELDS)

    def request(method, params=None):
        result = original(method, params)
        index = len(lab.actions)
        if method == "native.start":
            result.update(textSelectionProtocol=1, fieldTraversalProtocol=2)
        elif method == "native.stop":
            result.update(stopped=True)
        elif method == "native.action" and lab.actions[-1] == "select_text":
            result.update(verified=True, selected=index == 1 or changed, executed=index == 1 or changed)
        elif method == "native.observe":
            if index == fail_at:
                if cause == "late":
                    lab.control.interrupt_desktop(lab.control.desktop_run)
                else:
                    raise HostError(cause)
            result.update(version=1 + index * 2, selectable=True)
            if index:
                result["fieldStep"] = STATES[index - 1]
        return result

    def decide(index, last):
        if not index:
            return _request(True)
        if index == end + 1:
            assert not lab.requests[-1][0]
            return "Check the fields."
        return _command("computer_action", version=last["version"], **FIELDS[index - 1])

    lab.decide = decide
    with monkeypatch.context() as patch:
        patch.setattr(host, "request", request)
        _reply("edit", "Replace the first two fields in Test.")
    assert lab.actions == [cmd["action"] for cmd in FIELDS[:end]]
    assert not lab.control.target


def _history(lab, *, try_interact=False):
    def decide(index, previous):
        if not index:
            return _command("history_read")
        if index == 1 and try_interact:
            return _request(True)
        return "Check first."

    start = len(lab.requests)
    lab.decide = decide
    # An explicit request avoids the independent bare-resume guard.
    _reply("lookup", "Check the last edit and update field two in Test.")
    page = lab.requests[start + 1][1]
    assert "SYNTHETIC-" not in str(page)
    if try_interact:
        assert lab.requests[-1][1].get("code") == "DESKTOP_REVIEW_ONLY"
        assert not lab.control.target
        assert all("computer_action" not in tools for tools, _ in lab.requests[start:])
    return page["recentDesktopSteps"], page["desktopHandoff"]


@pytest.mark.parametrize("cause", ["FOCUS_CHANGED", "USER_TAKEOVER", "Plugin host timed out", "late"])
@pytest.mark.parametrize("fail_at,changed", [(2, True), (3, True), (4, False), (4, True)])
def test_required_status_loss_survives_window_retirement(local, pi_window, monkeypatch, fail_at, changed, cause):
    _edit(pi_window, local[0], monkeypatch, fail_at=fail_at, cause=cause, changed=changed)
    steps, handoff = _history(pi_window, try_interact=True)
    assert len(steps) == fail_at
    assert [s["state"] for s in steps[:-1]] == ["verified", "executed", "executed"][:fail_at - 1]
    assert all(s["readback"] == "status" and s["executed"] for s in steps[:-1])
    assert steps[-1] == {"seq": fail_at, "action": FIELDS[fail_at - 1]["action"],
                         "state": "unconfirmed", "executed": changed, "readback": "unavailable"}
    assert handoff["handedBack"] and handoff["requiresCheck"]


def test_completed_edit_keeps_independent_selection_and_dispatch_facts(local, pi_window, monkeypatch):
    _edit(pi_window, local[0], monkeypatch)
    steps, handoff = _history(pi_window)
    assert [step["state"] for step in steps] == ["verified", "executed", "executed", "verified", "executed"]
    assert [step["executed"] for step in steps] == [True, True, True, False, True]
    assert [step.get("readback") for step in steps] == ["status"] * 4 + [None]
    assert handoff["handedBack"] and not handoff["requiresCheck"]


@pytest.mark.parametrize("field", ["verified", "selected", "selectable", "fieldStep", "version", "executed"])
@pytest.mark.parametrize("corrupt", ["missing", "flipped", "wrong_type"])
def test_partial_selection_delivery_cannot_authorize_replacement(fields, field, corrupt):
    initial = fields.read(view="status")
    fields.native.publish_status(initial["version"])
    receipt = fields.act(initial["version"], action="select_text", mode="all")
    assert receipt["verified"] and receipt["fieldStep"] == "replace"
    version = receipt["version"]
    original = receipt.pop(field)
    if corrupt == "wrong_type":
        receipt[field] = int(original) if type(original) is bool else 1.0
    elif corrupt == "flipped":
        receipt[field] = not original if type(original) is bool else "navigate"

    accepted = fields.native.check_readback_delivery(receipt)
    fields.native.publish_status(version)
    result = fields.act(version, action="type", text="SYNTHETIC")
    assert not accepted and not result.get("executed")
    assert [item["action"] for item in fields.writes] == ["select_text"]
    assert fields.native.last_input.evidence() == {
        "seq": 1, "action": "select_text", "state": "unconfirmed", "executed": True, "readback": "unavailable",
    }
