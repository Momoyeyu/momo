"""No live desktop, OS events, user content or provider credentials."""
from contextlib import contextmanager
import json

import pytest

from app.core import db
from app.core.plugin_host import HostError
from app.services import checkpoint, coordinator, dialogue_history
from app.services.run_context import current_run
from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401


@contextmanager
def _run(runtime, name):
    with runtime.run(name, client="owner", lease=runtime.owner["leaseId"]):
        token = current_run.set(name)
        try:
            yield
        finally:
            current_run.reset(token)


@pytest.fixture
def session(local, monkeypatch):
    runtime, control, *_ = local
    monkeypatch.setattr(coordinator, "runtime", runtime)
    runtime.schema()
    control.window_views = control.can_control = control.can_point = True
    return runtime, control


def _begin(name):
    assert checkpoint.begin_turn("Synthetic user request.", checkpoint.generation(), db.now_iso(), run_id=name)


def _interrupted(session, count=1):
    runtime, control = session
    with _run(runtime, "first"):
        _begin("first")
        for _ in range(count):
            control.execute({"action": "observe"})
            control.execute({"action": "type", "text": "SYNTHETIC-DRAFT"}, 1)
        control.interrupt_desktop("first")
        checkpoint.interrupt_turn("Synthetic user request.", "", run_id="first")


@pytest.mark.parametrize("reason", [
    "NATIVE_UNAVAILABLE", "NATIVE_STOP_UNCONFIRMED", "FOCUS_CHANGED", "Plugin host timed out",
    "EVENT_FAILED", "TARGET_MOVED", "REVOKED", "STALE_OBSERVATION", "UNKNOWN_HOST_RESPONSE",
])
def test_failed_native_write_cannot_be_repeated_after_fresh_status(window, local, monkeypatch, reason):
    host = local[0].host
    request = host.request
    attempts, catalogs = [], []

    def fail(method, params=None):
        if method == "native.action":
            attempts.append(params["command"]["action"])
            if len(attempts) == 1:
                raise HostError(reason)
        return request(method, params)

    def script(results):
        if not results:
            return [_window_call("frame", view="status")]
        if "enter" not in results:
            return [_window_call("enter", "computer_action", action="key", key="enter", version=1)]
        if "seen" not in results and "computer_observe" in catalogs[-1]:
            return [_window_call("seen", view="status")]
        if ("repeat" not in results and "computer_action" in catalogs[-1]
                and "version" in results.get("seen", {})):
            return [_window_call("repeat", "computer_action", action="key", key="enter",
                                 version=results["seen"]["version"])]

    monkeypatch.setattr(host, "request", fail)
    turns = _window_turn(monkeypatch, script, catalogs=catalogs)
    assert not turns[-1][0]["enter"]["ok"]
    assert attempts == ["key"]
    assert all("computer_action" not in row for row in catalogs[2:])


def test_invalid_version_rejected_before_dispatch_allows_a_new_read(window, monkeypatch):
    def script(results):
        if "first" not in results:
            return [_window_call("first", view="status")]
        if "invalid" not in results:
            return [_window_call("invalid", "computer_action", action="key", key="tab", version=42)]
        if "second" not in results:
            return [_window_call("second", view="status")]
        if "valid" not in results:
            return [_window_call("valid", "computer_action", action="key", key="tab",
                                 version=results["second"]["version"])]

    result, _ = _window_turn(monkeypatch, script)[-1]
    assert result["invalid"]["code"] == "STALE_OBSERVATION"
    assert result["valid"]["executed"]
    assert [command["action"] for command in window.calls] == ["observe", "observe", "key"]


def test_steps_are_bounded_ordered_and_read_only(session):
    runtime, control = session
    _interrupted(session, 12)
    with _run(runtime, "next"):
        _begin("next")
        page = dialogue_history.read({})
        steps = page["recentDesktopSteps"]
        assert len(steps) == 8
        assert [step["seq"] for step in steps] == list(range(5, 13))
        assert all(step["action"] == "type" and step["state"] == "executed" for step in steps)
        assert all(step["executed"] is True for step in steps)
        assert page["desktopHandoff"]["handedBack"] and page["desktopHandoff"]["omitted"]
        assert page["lastDesktopInput"]["outcome"] == "unconfirmed"
        assert not control.target and not control.observation and not control.projection
        assert "SYNTHETIC-DRAFT" not in str(page)
        assert len(json.dumps(page, ensure_ascii=False).encode()) <= dialogue_history.MAX_PAGE_BYTES
        assert dialogue_history.read({}) == page
        for args in ({"query": "Synthetic"}, {"beforeSeq": 99}):
            assert "recentDesktopSteps" not in dialogue_history.read(args)


@pytest.mark.parametrize("reason", [
    "lease", "visit", "epoch", "host", "rebind", "consent", "expired", "other-audience",
    "deleted", "forgotten", "history-source", "retry", "intro", "later",
])
def test_steps_cannot_cross_access_or_recover_removed_history(session, local, reason):
    runtime, control, screen, permissions, _ = local
    _interrupted(session, 2)
    if reason == "lease":
        runtime.owner["leaseId"] = "replacement"
    if reason == "visit":
        screen.visit = object()
        control.end_visit(screen.visit)
    if reason == "epoch":
        runtime.epoch += 1
    if reason == "host":
        from copy import copy
        runtime.host = copy(runtime.host)
    if reason == "rebind":
        control.start(1, 12, ["observe", "interact"], "owner", "lease")
    if reason == "consent":
        permissions.consent(False)
        permissions.consent(True)
    if reason == "expired":
        control.last_input.dispatched -= 46
    if reason == "later":
        _begin("middle")
        checkpoint.append_sentence("Middle.", checkpoint.generation(), "middle", run_id="middle")
        with db.tx() as conn:
            conn.execute("UPDATE runs SET status='shown' WHERE id='middle'")
    with _run(runtime, "next"):
        if reason == "retry":
            assert checkpoint.begin_turn("Synthetic user request.", checkpoint.generation(), "now",
                                         run_id="next", retry_of="first")
        else:
            _begin("next")
        with db.tx() as conn:
            if reason == "other-audience":
                conn.execute("UPDATE run_audiences SET audience='elsewhere' WHERE run_id='first'")
            if reason == "history-source":
                conn.execute("UPDATE runs SET source='qq' WHERE id='first'")
            if reason == "deleted":
                conn.execute("DELETE FROM messages WHERE run_id='first'")
            if reason == "forgotten":
                conn.execute("INSERT INTO suppressed_sources(event_id, forgotten_at) SELECT event_id, 'now' FROM messages WHERE run_id='first'")
            if reason == "intro":
                conn.execute("INSERT INTO intro_runs(run_id) VALUES ('first')")
        page = dialogue_history.read({})
        assert "error" not in page and "lastDesktopInput" not in page
        if reason == "later":
            assert len(page["recentDesktopSteps"]) == 2
        else:
            assert "recentDesktopSteps" not in page and "desktopHandoff" not in page


def test_interrupted_evidence_is_ephemeral_even_when_permission_changes(session, local, monkeypatch):
    runtime, _ = session
    _interrupted(session)
    permissions = local[3]

    def script(results):
        if not results:
            return [_window_call("recent", "history_read")]
        if "again" not in results:
            assert "lastDesktopInput" in results["recent"]
            assert results["recent"]["recentDesktopSteps"][0]["state"] == "executed"
            permissions.consent(False)
            return [_window_call("again", "history_read")]

    with _run(runtime, "next"):
        turns = _window_turn(monkeypatch, script)
    for key in ("lastDesktopInput", "recentDesktopSteps", "desktopHandoff"):
        assert key not in turns[-1][0]["recent"] and key not in turns[-1][0]["again"]
        assert not db.query("SELECT 1 FROM pi_harness_entries WHERE body LIKE ?", (f"%{key}%",))


def test_handoff_is_rechecked_between_lookup_and_actual_projection(session, local, monkeypatch):
    from app.services import turn
    runtime, _ = session
    _interrupted(session)
    original = turn.run_call

    def withdraw(call, *args, **kwargs):
        row = original(call, *args, **kwargs)
        if call["function"]["name"] == "history_read":
            local[3].consent(False)
        return row

    monkeypatch.setattr(turn, "run_call", withdraw)
    with _run(runtime, "next"):
        result, _ = _window_turn(monkeypatch, lambda rows: None if rows else [_window_call("recent", "history_read")])[-1]
    assert "lastDesktopInput" not in result["recent"]
    assert "recentDesktopSteps" not in result["recent"]


def test_unknown_type_cannot_be_replayed_in_a_follow_up(session, local, monkeypatch):
    runtime, control = session
    host = runtime.host
    request = host.request
    attempts = []

    def fail(method, params=None):
        if method == "native.observe":
            return dict(view="status", version=1, bounds={"width": 120, "height": 60})
        if method == "native.action":
            attempts.append(params["command"]["action"])
            if len(attempts) == 1:
                raise HostError("Plugin host timed out")
        return request(method, params)

    def script(results):
        if not results:
            return [_window_call("frame", view="status")]
        if "write" not in results and "computer_action" in catalogs[-1]:
            return [_window_call("write", "computer_action", action="type", version=1, text="SYNTHETIC-DRAFT")]

    monkeypatch.setattr(host, "request", fail)
    catalogs = []
    with _run(runtime, "first"):
        result, _ = _window_turn(monkeypatch, script, catalogs=catalogs)[-1]
        assert result["write"]["code"] == "NATIVE_TIMEOUT"
    catalogs.clear()
    with _run(runtime, "second"):
        result, _ = _window_turn(monkeypatch, script, catalogs=catalogs)[-1]
        assert result["frame"]["view"] == "status"
        assert not any("computer_action" in catalog or "browser_action" in catalog for catalog in catalogs)
    assert attempts == ["type"]


def _control_history(session, monkeypatch, commands):
    runtime, control = session
    original = runtime.host.request
    count = 0

    def host(method, params=None):
        nonlocal count
        if method == "native.observe":
            count += 1
            return {"view": "control", "version": count, "match": "unique", "role": "AXCheckBox",
                    "checked": False, "enabled": True, "query": "SYNTHETIC-LABEL", "title": "SYNTHETIC-TITLE"}
        if method == "native.action":
            reply = commands[count - 1][1]
            if isinstance(reply, Exception):
                raise reply
            return reply
        return original(method, params)

    monkeypatch.setattr(runtime.host, "request", host)
    with _run(runtime, "first"):
        _begin("first")
        for index, (command, _) in enumerate(commands):
            control.execute({"action": "observe", "view": "control", "query": "SYNTHETIC-LABEL"},
                            for_projection=True)
            control.publish_status(index + 1)
            try:
                control.execute(command, index + 1)
            except HostError as error:
                assert error is commands[index][1]
        control.interrupt_desktop("first")
        checkpoint.interrupt_turn("Synthetic user request.", "", run_id="first")
    with _run(runtime, "next"):
        _begin("next")
        page = dialogue_history.read({})
        assert "SYNTHETIC" not in json.dumps(page)
        return page


def test_already_checked_changed_and_indicated_are_three_distinct_outcomes(session, monkeypatch):
    page = _control_history(session, monkeypatch, [
        ({"action": "set_checked", "checked": False}, {"executed": False, "verified": True, "checked": False}),
        ({"action": "set_checked", "checked": True}, {"executed": True, "verified": True, "checked": True}),
        ({"action": "point"}, {"executed": False, "indicated": True}),
    ])
    assert page["recentDesktopSteps"] == [
        {"seq": 1, "action": "set_checked", "executed": False, "state": "verified", "checked": False},
        {"seq": 2, "action": "set_checked", "executed": True, "state": "verified", "checked": True},
        {"seq": 3, "action": "point", "state": "indicated", "executed": False},
    ]
    assert page["lastDesktopInput"]["outcome"] == "indicated"


@pytest.mark.parametrize("error", ["REVIEW_SEND", "REVIEW_DELETE", "REVIEW_PAYMENT",
                                   "FOCUS_CHANGED", "USER_TAKEOVER", "Plugin host timed out"])
def test_native_refusal_or_interruption_does_not_eclipse_a_verified_step(session, monkeypatch, error):
    page = _control_history(session, monkeypatch, [
        ({"action": "set_checked", "checked": True}, {"executed": True, "verified": True, "checked": True}),
        ({"action": "set_checked", "checked": False}, HostError(error)),
    ])
    first, second = page["recentDesktopSteps"]
    assert first["state"] == "verified" and first["checked"] is True
    assert page["desktopHandoff"]["requiresCheck"] and page["desktopHandoff"]["handedBack"]
    assert error not in str(page)
    if error.startswith("REVIEW_"):
        assert second == {"seq": 2, "action": "set_checked", "state": "handed_back", "executed": False}
        assert "lastDesktopInput" not in page
    else:
        assert second == {"seq": 2, "action": "set_checked", "state": "unconfirmed"}


@pytest.mark.parametrize("changed", [True, False, None])
def test_retired_readback_preserves_the_effect_and_no_locations(window, monkeypatch, changed):
    if changed:
        window.delta = {"x": 9, "y": 15, "width": 88, "height": 52}

    def script(results):
        if not results:
            return [_window_call("initial", view="overview")]
        if "act" not in results:
            return [_window_call("act", "computer_action", action="click", x=25, y=37, version=1,
                                 after="changes" if changed is not None else "overview")]
        if "later" not in results:
            return [_window_call("later", view="status")]

    results, _ = _window_turn(monkeypatch, script)[-1]
    step = window.native.last_input.evidence()
    assert step["readback"] == ("changes" if changed is not None else "overview")
    assert step["executed"] and step["state"] == "executed"
    assert step.get("changed") is changed and results["act"].get("changed") is changed
    assert not results["act"]["verified"]
    for key in ("x", "y", "version", "bounds", "observedAt", "sourceRect", "data", "label", "imageWidth"):
        assert key not in step


def test_failed_readback_is_not_a_failed_write(window):
    window.read(view="overview")
    window.project()
    window.override = {"data": "SYNTHETIC_BAD_PNG"}
    result = window.act(1, action="key", key="enter", after="overview")
    assert result["executed"] and not result["verified"]
    assert window.native.last_input.evidence() == {
        "seq": 1, "action": "key", "state": "unconfirmed", "executed": True, "readback": "unavailable",
    }


def test_expired_prefix_cannot_borrow_the_lifetime_of_a_later_step(session):
    runtime, control = session
    _interrupted(session, 3)
    control.recent_steps.steps[0].dispatched -= 46
    with _run(runtime, "next"):
        _begin("next")
        page = dialogue_history.read({})
        assert [step["seq"] for step in page["recentDesktopSteps"]] == [2, 3]
        assert page["desktopHandoff"]["omitted"]


@pytest.mark.parametrize("cause", ["type-timeout", "focus", "player-stop", "pending-image", "review"])
def test_resuming_after_uncertainty_cannot_rebind_with_input(cause, session, monkeypatch):
    from app.services import computer_tools
    runtime, native = session
    host = runtime.host
    original = host.request
    actions, bindings = [], []

    def attempt(method, params=None):
        if method == "native.start":
            bindings.append(params["permissions"])
            return {**original(method, params), "observationProtocol": 1}
        if method == "native.action":
            actions.append(params["command"]["action"])
            if cause in ("type-timeout", "focus", "review"):
                raise HostError({"type-timeout":"Plugin host timed out", "focus":"FOCUS_CHANGED",
                                 "review":"REVIEW_SEND"}[cause])
        if method == "native.observe":
            return dict(view="status", version=1, bounds={"width": 160, "height": 80})
        return original(method, params)

    monkeypatch.setattr(host, "request", attempt)
    with _run(runtime, "first"):
        _begin("first")
        native.execute({"action":"observe", "view":"status"})
        cmd = {"action":"key", "key":"enter"}
        if cause == "type-timeout":
            cmd = {"action":"type", "text":"No second attempt."}
        if cause == "pending-image":
            # The host dispatched the input, but the post-action image did not reach the model.
            response = json.loads(computer_tools.execute("computer_action", {**cmd, "version":1, "after":"overview"}))
            assert response["readback"] == "unavailable"
        else:
            try:
                native.execute(cmd, 1)
            except HostError:
                assert cause != "player-stop"
        native.interrupt_desktop("first")
        checkpoint.interrupt_turn("Synthetic user request.", "", run_id="first")

    catalogs = []

    def script(rows):
        if "history" not in rows:
            return [_window_call("history", "history_read")]
        if "bind" not in rows and "computer_request" in catalogs[-1]:
            return [_window_call("bind", "computer_request", application="Test", permissions=["observe","interact"],
                                 view="status")]
        if "again" not in rows and "computer_action" in catalogs[-1]:
            return [_window_call("again", "computer_action", version=1, **cmd)]

    with _run(runtime, "second"):
        turns = _window_turn(monkeypatch, script, catalogs=catalogs)
        assert turns[1][0]["history"]["desktopHandoff"]["requiresCheck"]
        assert all("computer_action" not in tools for tools in catalogs)
    assert all("interact" not in requested for requested in bindings)
    assert actions == [cmd["action"]]


def test_new_client_cannot_read_steps_even_if_lease_label_matches(session):
    runtime, _ = session
    _interrupted(session)
    runtime.owner["clientId"] = "replacement"
    with runtime.run("second", client="replacement", lease="lease"):
        token = current_run.set("second")
        try:
            _begin("second")
            page = dialogue_history.read({})
            assert "recentDesktopSteps" not in page and "lastDesktopInput" not in page
        finally:
            current_run.reset(token)


@pytest.mark.parametrize("after", ["status", "overview", "changes"])
def test_reused_version_cannot_confirm_text_or_allow_another_input(session, local, monkeypatch, after):
    runtime, control = session
    host = runtime.host
    original = host.request

    def request(method, params=None):
        if method == "native.observe":
            return {"view":"status","version":1,"bounds":{"width":300,"height":200}}
        return original(method, params)

    monkeypatch.setattr(host, "request", request)
    from app.services import computer_tools
    with _run(runtime, "first"):
        _begin("first")
        control.execute({"action":"observe","view":"status"})
        response = json.loads(computer_tools.execute("computer_action", {
            "action": "type", "text": "SYNTHETIC-DRAFT", "version": 1, "after":after,
        }))
        assert response.get("readback") == "unavailable" and response["executed"]
        assert not control.observation and control.last_input.state == "unconfirmed"


@pytest.mark.parametrize("action", ["click", "scroll"])
def test_pixel_proof_rejection_requires_a_new_view_and_cannot_be_mistaken_for_execution(
        window, local, monkeypatch, action):
    host = local[0].host
    request = host.request
    seen = []

    def reject_once(method, params=None):
        if method == "native.action":
            seen.append(params["version"])
            if len(seen) == 1:
                raise HostError("STALE_OBSERVATION")
        return request(method, params)

    def script(results):
        if not results:
            return [_window_call("first", view="overview")]
        if "miss" not in results:
            return [_window_call("miss", "computer_action", version=1, action=action, x=21, y=22,
                                 **({"delta": 2} if action == "scroll" else {}))]
        if "fresh" not in results:
            step = window.native.last_input
            assert step.evidence() == {"seq":1, "action":action, "state":"not_sent", "executed":False}
            assert not window.native.observation
            return [_window_call("fresh", view="overview")]
        if "act" not in results:
            return [_window_call("act", "computer_action", version=results["fresh"]["version"],
                                 action="click", x=220, y=305)]

    monkeypatch.setattr(host, "request", reject_once)
    result, _ = _window_turn(monkeypatch, script)[-1]
    assert result["miss"]["code"] == "STALE_OBSERVATION"
    assert result["miss"]["executed"] is False and not result["miss"]["verified"]
    assert seen == [1, 2] and result["act"]["executed"]
    assert window.calls[-1] == {"action":"click","x":440,"y":610}


def test_pending_pixels_cannot_become_a_successful_readback_until_delivered(window):
    from app.services import computer_tools
    assert window.read(view="overview")["version"] == 1
    window.project()
    assert window.act(1, action="key", key="enter", after="overview")["executed"]
    step = window.native.last_input
    assert step.evidence()["readback"] == "unavailable" and step.outcome == "unconfirmed"
    assert not window.act(3, action="key", key="enter").get("executed")
    assert window.project() == (512, 384)
    assert step.evidence()["readback"] == "overview" and step.outcome == "executed"
    assert window.act(3, action="key", key="tab", after="overview")["executed"]
    newer = window.native.last_input
    computer_tools.discard_observation()
    assert newer.outcome == "unconfirmed" and newer.evidence()["readback"] == "unavailable"
    assert not window.act(5, action="key", key="tab").get("executed")


def test_explicit_history_receipt_never_follows_a_later_unrelated_lookup(session, monkeypatch):
    runtime, _ = session
    _interrupted(session)
    with _run(runtime, "next"):
        def script(rows):
            if not rows:
                return [_window_call("past", "history_read")]
            if "lookup" not in rows:
                assert "recentDesktopSteps" in rows["past"]
                return [_window_call("lookup", "history_read", query="Synthetic")]

        rows, _ = _window_turn(monkeypatch, script)[-1]
        for field in ("recentDesktopSteps", "lastDesktopInput", "desktopHandoff"):
            assert field not in rows["past"] and field not in rows["lookup"]


def test_compaction_page_reference_cannot_restore_a_handoff():
    projection = dialogue_history.HandoffProjection()
    receipt = {"messages":[],"recentDesktopSteps":[{"seq":1,"state":"executed","action":"key"}],
               "desktopHandoff":{"handedBack":True}}
    call = {"role":"tool","tool_call_id":"past","content":json.dumps(receipt)}
    projection.detach("past", call, receipt)
    assert json.loads(call["content"]) == {"messages":[]}
    for message in ("entryId=offloaded", '{"entryId":"page"}', "not JSON", "null"):
        row = {**call, "content":message}
        projection.project([row])
        assert row["content"] == message
    text = '{"messages":[{"text":"literal desktopHandoff"}]}'
    other = {**call, "content":text, "tool_call_id":"other"}
    projection.project([other])
    assert other["content"] == text


@pytest.mark.parametrize("after", ["changes", "overview", "status"])
def test_following_tool_in_same_packet_cannot_erase_a_pending_readback(window, monkeypatch, after):
    catalogs = []

    def script(rows):
        if not rows:
            return [_window_call("start", view="overview")]
        if "input" not in rows:
            return [_window_call("input", "computer_action", version=1, action="key", key="enter", after=after),
                    _window_call("replace", view="status")]
        if "again" not in rows and "computer_action" in catalogs[-1]:
            return [_window_call("again", "computer_action", version=rows["replace"]["version"],
                                 action="key", key="enter")]

    _window_turn(monkeypatch, script, catalogs=catalogs)
    assert [c for c in window.calls if c.get("action") == "key"] == [{"action":"key","key":"enter"}]
    assert "computer_action" not in catalogs[-1] and "computer_request" not in catalogs[-1]
    assert window.native.last_input.evidence()["state"] == "unconfirmed"


@pytest.mark.parametrize("rotate", ["lease", "client", "host", "instance"])
def test_ordinary_binding_must_not_be_inherited_without_a_new_grant(session, rotate):
    runtime, control = session
    from copy import copy
    if rotate == "host":
        runtime.host = copy(runtime.host)
    elif rotate == "instance":
        runtime.host.host_instance = "other"
    else:
        runtime.owner[rotate + "Id"] = "replacement"
    with runtime.run("fresh", client=runtime.owner["clientId"], lease=runtime.owner["leaseId"]):
        token = current_run.set("fresh")
        try:
            _begin("fresh")
            with pytest.raises(ValueError):
                control.execute({"action":"observe","view":"status"})
        finally:
            current_run.reset(token)


@pytest.mark.parametrize("method", ["release", "observe-only", "failed-rebind"])
def test_model_cannot_remove_a_pending_check_by_releasing_or_rebinding(session, method, monkeypatch):
    runtime, control = session
    host = runtime.host
    request = host.request
    effects = []

    def fail(method, params=None):
        if method == "native.action":
            effects.append(params["command"]["action"])
            if len(effects) == 1:
                raise HostError("Plugin host timed out")
        if method == "native.start":
            return {**request(method, params), "observationProtocol":1}
        if method == "native.observe":
            return dict(view="status", version=1, bounds={"width": 120, "height": 60})
        return request(method, params)

    monkeypatch.setattr(host, "request", fail)
    with _run(runtime, "first"):
        _begin("first")
        control.execute({"action":"observe","view":"status"})
        with pytest.raises(HostError):
            control.execute({"action":"type","text":"SYNTHETIC-DRAFT"}, 1)
        if method != "release":
            control.interrupt_desktop("first")
        checkpoint.interrupt_turn("Synthetic user request.", "", run_id="first")

    def change(rows):
        if rows:
            return
        if method == "release":
            return [_window_call("release", "computer_release")]
        return [_window_call("check", "computer_request", application="Wrong" if method == "failed-rebind" else "Test",
                             permissions=["observe"], view="status", releaseAtEnd=True)]

    with _run(runtime, "second"):
        _window_turn(monkeypatch, change)
    with _run(runtime, "third"):
        _begin("third")
        assert control.requires_review()
        with pytest.raises(ValueError):
            control.start(1, 12, ["observe", "interact"], None, None)
    assert effects == ["type"]


def test_released_reply_keeps_verified_step_when_disconnect_cleanup_wins(session, monkeypatch):
    """Disconnect can settle the ticket before the stop worker observes its run."""
    runtime, control = session
    request = runtime.host.request

    def handle(method, params=None):
        if method == "native.observe":
            return {"view":"control", "version":1, "match":"unique", "role":"AXCheckBox",
                    "checked":False, "enabled":True}
        if method == "native.action":
            return {"executed":True,"verified":True,"checked":True}
        return request(method, params)

    monkeypatch.setattr(runtime.host, "request", handle)
    with _run(runtime, "first"):
        _begin("first")
        control.execute({"action":"observe","view":"control","query":"Test"}, for_projection=True)
        control.publish_status(1)
        assert control.execute({"action":"set_checked","checked":True}, 1)["verified"]
        control.stop("momo_released_window")
    assert not runtime.can_interrupt_local_reply("first")
    control.interrupt_desktop("first")
    checkpoint.interrupt_turn("Synthetic user request.", "", run_id="first")
    with _run(runtime, "second"):
        _begin("second")
        result = dialogue_history.read({})
        assert result["lastDesktopInput"]["outcome"] == "verified"
        assert result["desktopHandoff"]["handedBack"]
        assert result["recentDesktopSteps"][0]["checked"]
        assert not control.target and not control.observation


def test_stream_unwind_retires_only_its_own_binding_before_the_stop_worker_runs(window, local, monkeypatch):
    from app.services import llm, turn
    from app.services.run_context import CoordinationError
    runtime, control = local[:2]
    control.stop()
    window.calls.clear()
    disconnected = False

    def check(*, refresh=False):
        if disconnected:
            raise CoordinationError("Transport closed")

    def provider(*args, **kwargs):
        nonlocal disconnected
        if not control.target:
            yield {"type":"tool_calls", "calls":[_window_call(
                "opening", "computer_request", application="Test", permissions=["observe", "interact"])]}
            return
        disconnected = True
        yield {"type":"text", "delta":"Unseen late text."}

    monkeypatch.setattr(llm, "chat_stream", provider)
    monkeypatch.setattr(coordinator, "runtime", runtime)
    events = list(turn.run_turn("Open the synthetic window.", run_id=current_run.get(), validate_event=check))
    assert disconnected and not [event for event in events if event["t"] in ("sentence", "error")]
    assert window.calls.count("native.start") == 1
    assert not control.target and window.calls.count("native.stop") == 1
    control.interrupt_desktop(current_run.get())
    assert window.calls.count("native.stop") == 1
