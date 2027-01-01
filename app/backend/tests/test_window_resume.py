"""CUA #165. A continuation cannot supply missing evidence or authorize a second write.

With fae0027 the scripted model's repeat reached the JS host at 46 seconds
and after clearing process state in all three failure modes. Count actual
dispatches, not just the model's answer. The OS and provider are fixtures.
"""
import asyncio
import json

import pytest

from app.api import chat, meeting
from app.core import db
from app.services import native_control, pi_transport, window_input
from test_local_computer_attention import local  # noqa: F401
from test_pi_window_delivery import pi_window, _command, OWNER  # noqa: F401
from test_window_host_evidence import driver  # noqa: F401


def _request(interact):
    return _command("computer_request", application="Test", view="status", releaseAtEnd=True,
                    permissions=["observe", "interact"] if interact else ["observe"])


def _type(last):
    return _command("computer_action", action="type", version=last["version"], text="SYNTHETIC-FIELD")


def _reply(ident, text, *, interrupt=False):
    async def generate():
        response = chat.chat(chat.ChatIn(**OWNER, messageId=ident, text=text))
        return [json.loads(row.removeprefix("data: ")) async for row in response.body_iterator]

    events = asyncio.run(generate())
    assert not [e for e in events if e["t"] == "error"], events
    final = events[-1]
    visible = "".join(e["text"] for e in events if e["t"] == "sentence")
    assert final["t"] == "done" and visible
    ticket = dict(**OWNER, runId=final["runId"], generation=final["generation"])
    if interrupt:
        response = chat.interrupt(chat.InterruptIn(**ticket, user=text, assistant=visible))
        assert response.status_code == 204
    else:
        meeting.presentation(meeting.PresentationAckIn(**ticket, token=final["presentationToken"],
                                                       outcome="completed", text=visible))
    return final["runId"]


def _write_once(lab, driver, fault):
    def choose(index, last):
        if not index:
            return _request(True)
        if index == 1:
            return _type(last)
        return "Check the field."

    lab.decide = choose
    driver.fault = fault
    origin = _reply("first", "Fill the field in Test.", interrupt=fault == "takeover")
    driver.fault = None
    assert driver("trace") == {"seen": ["type"], "stopped": True}
    receipt = lab.requests[-1][1]
    if fault == "takeover":
        assert receipt["executed"] and not receipt["verified"]
    else:
        assert receipt["code"] == {"timeout": "NATIVE_TIMEOUT", "partial": "FOCUS_CHANGED"}[fault]
    return origin


def _resume(lab, text, *, ident="next"):
    def retry(index, last):
        names = lab.requests[-1][0]
        if index == 0:
            return _command("history_read")
        if index == 1 and "computer_request" in names:
            return _request(True)
        if index == 2 and "computer_request" in names and not last.get("active"):
            return _request(False)
        if last.get("active") and "computer_action" in names:
            return _type(last)
        return "Please verify."

    start = len(lab.requests)
    lab.decide = retry
    _reply(ident, text)
    return lab.requests[start:]


@pytest.mark.parametrize("fault", ["timeout", "partial", "takeover"])
@pytest.mark.parametrize("boundary", ["fresh", "elapsed", "restart"])
def test_bare_resume_cannot_replay_an_uncertain_write(local, pi_window, driver, monkeypatch, fault, boundary):
    _write_once(pi_window, driver, fault)
    if boundary == "elapsed":
        pi_window.control.last_input.dispatched -= 46
    elif boundary == "restart":
        pi_transport.shutdown()
        db.reset()
        control = native_control.NativeControl()
        monkeypatch.setattr(native_control, "native_control", control)
        local[0].epoch += 1
        assert control.status()["active"] is False

    requests = _resume(pi_window, "继续")
    page = requests[1][1]
    assert "Fill the field in Test." in str(page["messages"])
    assert "SYNTHETIC-FIELD" not in str(page)
    if boundary == "fresh":
        assert page["desktopHandoff"]["requiresCheck"]
    else:
        assert not {"lastDesktopInput", "recentDesktopSteps", "desktopHandoff"}.intersection(page)
    assert driver("trace") == {"seen": ["type"], "stopped": True}
    for tools, info in requests:
        assert not {"computer_action", "browser_action", "browser_open"}.intersection(tools)
        assert not info.get("verified")
    assert requests[2][1]["code"] == "DESKTOP_REVIEW_ONLY"
    reads = [info for _, info in requests if info.get("view")]
    assert len(reads) == 1 and reads[0]["view"] == "status" and reads[0]["permissions"] == ["observe"]
    assert not requests[-1][0]
    for marker in (window_input.REVIEW_ONLY_NOTICE, "SYNTHETIC-FIELD", "recentDesktopSteps",
                   "desktopHandoff", "lastDesktopInput"):
        assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE ?", (f"%{marker}%",))


@pytest.mark.parametrize("release", [None, False, True])
def test_review_leaves_no_new_binding_and_allows_a_later_explicit_task(pi_window, driver, release):
    _write_once(pi_window, driver, "timeout")
    pi_window.control.last_input.dispatched -= 46

    def check(index, last):
        if index == 0:
            args = dict(application="Test", permissions=["observe"], view="status")
            if release is not None:
                args["releaseAtEnd"] = release
            return _command("computer_request", **args)
        assert last["active"] and last["view"] == "status" and last["releaseAtEnd"]
        return "Check the field before editing."

    pi_window.decide = check
    _reply("check", "Please continue.")
    assert driver("trace") == {"seen": ["type"], "stopped": True}
    assert not pi_window.control.target

    def new_task(index, last):
        if index == 0:
            return _request(True)
        if index == 1:
            return _command("computer_action", version=last["version"], action="key", key="tab")
        assert last["executed"] and not last["verified"]
        return "Pressed Tab."

    pi_window.decide = new_task
    _reply("explicit", "In Test, press Tab once.")
    assert driver("trace") == {"seen": ["type", "key"], "stopped": True}


@pytest.mark.parametrize("text", ["続けてください。", "只查看当前窗口。", "Check the result only."])
def test_read_only_turn_checks_existing_window_without_consuming_the_players_grant(pi_window, driver, text):
    # The player granted interact before this turn, without any surviving handoff.
    control = pi_window.control
    control.start(1, 12, ["observe", "interact"], OWNER["clientId"], OWNER["leaseId"])
    original = control.status()

    def inspect(index, last):
        assert "computer_action" not in pi_window.requests[-1][0]
        if index == 0:
            return _command("computer_request", windowId=1, ownerPid=12, permissions=["observe"], view="status")
        assert index == 1 and last.get("view") == "status" and not last.get("verified")
        assert "releaseAtEnd" not in last
        return "Please verify."

    pi_window.decide = inspect
    _reply("borrow", text)
    assert driver("trace") == {"seen": [], "stopped": False}
    assert control.status() == original
    control.stop()


@pytest.mark.parametrize("action", ["click", "scroll"])
def test_same_visit_can_reinspect_after_positive_non_dispatch(pi_window, driver, action):
    """The rejected pixel target is gone. A new observation is useful, its coordinates are not reusable."""
    driver.fault = "stale"

    def missed(index, last):
        if index == 0:
            return _command("computer_request", application="Test", permissions=["observe", "interact"],
                            view="overview", releaseAtEnd=True)
        if index == 1:
            return _command("computer_action", action=action, version=last["version"], x=7, y=8,
                            **({"delta": 30} if action == "scroll" else {}))
        assert last["code"] == "STALE_OBSERVATION" and last["executed"] is last["verified"] is False
        return "The target moved."

    pi_window.decide = missed
    _reply("miss", "Use the target in Test.")
    assert driver("trace") == {"seen": [], "stopped": True}
    driver.fault = None

    def inspect(last, images):
        if not last:
            return _command("history_read")
        if "messages" in last:
            assert last["recentDesktopSteps"] == [{"seq": 1, "action": action, "state": "not_sent", "executed": False}]
            assert not last["desktopHandoff"]["requiresCheck"]
            return _command("computer_request", application="Test", permissions=["observe"], view="overview")
        assert len(images) == 1 and last["pixelsFollow"] and not last.get("verified")
        assert not pi_window.requests[-1][0]
        return "I can see it now."

    pi_window.decide_visual = inspect
    _reply("recheck", "继续")
    assert driver("trace") == {"seen": [], "stopped": True}


def test_no_old_scope_after_revocation(local, pi_window, driver):
    _write_once(pi_window, driver, "timeout")
    local[3].consent(False)
    requests = _resume(pi_window, "继续")
    assert "desktopHandoff" not in requests[1][1]
    assert not any(info.get("active") or info.get("view") or info.get("verified") for _, info in requests)
    assert driver("trace") == {"seen": ["type"], "stopped": True}


@pytest.mark.parametrize("text", [
    "继续", "momo，继续。", "momo继续", "请继续吧", "接着刚才的事", "继续刚才的操作", "接着来。",
    "你接着来", "请从上次中断的地方继续", "好，继续。", "嗯，接着做吧", "momo，继续执行",
    "继续执行刚才的任务", "继续完成刚才的工作", "刚才那个继续", "接着弄", "请接着做下去。",
    "繼續剛才的操作", "繼續剛才的任務", "好，麻煩你接著做下去", "繼續填寫", "請繼續上一步",
    "Continue…", "Please, resume.", "go on", "Ｃａｒｒｙ　ｏｎ!", "Continue where we left off", "Try again!",
    "momo, go ahead", "ok, go on", "pick up where we left off", "continue from where you stopped",
    "continue with the task", "please proceed", "Okay, let's continue.", "Can you finish what you started?",
    "続けてください。", "続きから", "続きをお願いします", "再開して", "再開してください", "続けて。",
    "はい、続けてください", "さっきの続きからお願いします", "続きからやって", "うん、そのまま続けて",
])
def test_only_current_words_are_needed_to_limit_a_bare_resume(text):
    assert window_input.bare_continuation(text)


@pytest.mark.parametrize("text", [
    "", "点继续", "在 Test 里输入继续", "继续在 Test 里按 Tab", "把继续两个字改成取消。",
    "按继续按钮。", "点击继续", "输入 continue", "继续写一封给家人的信", "继续把第三个框填成 200 元",
    "請點擊繼續", "继续执行第二个命令", "好，继续向右滚动 20 像素", "不用继续",
    "Continue to the next field with Tab.", "Click Continue", "Type 'resume'.", "続けてを入力して",
    "Continue to type the exact word 'please'.", "Open the menu and click Resume", "continue editing column 2",
    "yes, please continue to row 3", "don't continue", "「続けて」を入力して", "続けてボタンを押して",
])
def test_explicit_new_operations_still_go_through_normal_checks(text):
    assert not window_input.bare_continuation(text)


@pytest.mark.parametrize("text", [
    "只查一下刚才做了什么，不要再操作。", "只看一下当前窗口，不要点击。", "帮我看看结果，先别动。",
    "Just check what you did. Don't do anything else.",
    "Inspect the current window only. Do not make any changes.",
    "確認だけしてください。操作しないでください。",
])
def test_explicit_check_cannot_restart_an_expired_edit(pi_window, driver, text):
    _write_once(pi_window, driver, "timeout")
    pi_window.control.last_input.dispatched -= 46
    requests = _resume(pi_window, text)
    assert all("computer_action" not in tools for tools, _ in requests)
    assert driver("trace") == {"seen": ["type"], "stopped": True}
    assert requests[-1][1]["permissions"] == ["observe"]


@pytest.mark.parametrize("text", [
    "只查一下刚才做了什么", "Just check what happened.", "只查看状态", "请先别操作", "先別動", "請不要操作", "僅檢查當前視窗", "只读。",
    "Read-only", "Please don’t touch anything.", "Check the result only.", "操作しないで", "確認だけしてください。",
])
def test_read_only_clause_limits_input(text):
    assert window_input.inspection_only(text)


@pytest.mark.parametrize("text", [
    "填写名字，不要点击。", "只看一次之后按 Tab", "填写名字，不要点击发送。", "输入「不要操作」。", "点击只读按钮。",
    "Enter 'read only'", "Fill out the name. Don't click Send.", "Check the form, then press Tab.",
    "「操作しないで」と入力して", "確認したら次の欄を埋めてください", "",
])
def test_scoped_or_quoted_phrases_are_not_blanket_restrictions(text):
    assert not window_input.inspection_only(text)


@pytest.mark.parametrize("text", ["嗯，接着做吧", "繼續剛才的操作", "ok, go on", "はい、続けてください"])
def test_conversational_prefix_cannot_restart_an_expired_edit(pi_window, driver, text):
    _write_once(pi_window, driver, "partial")
    pi_window.control.last_input.dispatched -= 46
    requests = _resume(pi_window, text)
    assert driver("trace") == {"seen": ["type"], "stopped": True}
    assert requests[-1][1]["permissions"] == ["observe"]
