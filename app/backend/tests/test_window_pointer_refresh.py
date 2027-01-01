"""An explicitly requested new overview can accompany a rejected pointer action."""
import asyncio

import pytest

from app.core.plugin_host import HostError
from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401
from test_pi_window_delivery import REQUEST, _answer, _command, pi_window  # noqa: F401
from test_window_host_evidence import driver  # noqa: F401


@pytest.fixture
def moving(window, local, monkeypatch):
    host = local[0].host
    actual = host.request
    window.attempts = []
    window.fault = "STALE_OBSERVATION"

    def request(method, params=None):
        if method == "native.action":
            window.attempts.append((params["version"], params["command"]))
            if len(window.attempts) == 1:
                raise HostError(window.fault)
        return actual(method, params)

    monkeypatch.setattr(host, "request", request)
    return window


@pytest.mark.parametrize("action", ["click", "scroll"])
@pytest.mark.parametrize("inline", [False, True])
def test_recover_a_moved_target_without_resending_the_pointer(moving, monkeypatch, action, inline):
    def script(results):
        if not results:
            return [_window_call("initial", view="overview")]
        if "miss" not in results:
            return [_window_call("miss", "computer_action", action=action, version=results["initial"]["version"],
                                 x=10, y=20, **({"delta":32} if action == "scroll" else {}),
                                 **({"after":"overview"} if inline else {}))]
        if "fixed" not in results:
            if not inline and "new" not in results:
                return [_window_call("new", view="overview")]
            fresh = results["miss" if inline else "new"]
            assert fresh.get("pixelsFollow") is True and fresh["view"] == "overview"
            assert fresh["version"] > results["initial"]["version"]
            assert moving.native.last_input.outcome == "not_sent"
            return [_window_call("fixed", "computer_action", action="click", version=fresh["version"],
                                 x=170, y=90)]

    trips = _window_turn(monkeypatch, script)
    missed, images = trips[2]
    assert missed["miss"]["code"] == "STALE_OBSERVATION"
    assert missed["miss"]["executed"] is missed["miss"]["verified"] is False
    assert missed["miss"]["ok"] is False
    assert images == ([(512, 384)] if inline else [])
    assert len(trips) == (4 if inline else 5)
    assert [v for v, command in moving.attempts] == [1, 2]
    assert moving.attempts[-1][1] == {"action":"click", "x":340, "y":180}
    assert [cmd["action"] for cmd in moving.calls] == ["observe", "observe", "click"]
    assert trips[-1][0]["fixed"]["executed"] and not trips[-1][1]


@pytest.mark.parametrize("fault", ["NATIVE_TIMEOUT", "EVENT_FAILED", "USER_TAKEOVER", "FOCUS_CHANGED",
                                   "REVOKED", "TARGET_MOVED", "REVIEW_SEND", "NATIVE_UNAVAILABLE"])
def test_only_a_confirmed_pre_dispatch_rejection_can_refresh(moving, fault):
    moving.fault = fault
    first = moving.read(view="overview")
    moving.project()
    result = moving.act(first["version"], action="click", x=10, y=20, after="overview")
    assert not result["ok"] and "version" not in result and not result.get("pixelsFollow")
    assert len(moving.attempts) == 1 and moving.project() is None
    assert len([c for c in moving.calls if isinstance(c, dict) and c["action"] == "observe"]) == 1


@pytest.mark.parametrize("after", ["changes", "status", None])
def test_no_implicit_upgrade_to_a_full_image(moving, after):
    initial = moving.read(view="overview")
    moving.project()
    result = moving.act(initial["version"],action="scroll",x=5,y=20,delta=4,**({"after":after} if after else {}))
    assert result["code"] == "STALE_OBSERVATION" and result["executed"] is False
    assert len(moving.calls) == 1 and len(moving.attempts) == 1 and moving.project() is None


def test_same_batch_and_preflight_cannot_borrow_a_refreshed_view(moving, monkeypatch):
    def attempt(label, version):
        return _window_call(label, "computer_action", action="click", version=version, x=30, y=40, after="overview")

    def script(results):
        if not results:
            return [_window_call("frame", view="overview")]
        if "miss" not in results:
            return [attempt("miss",1),attempt("guess",2)]
        if "old" not in results:
            return [attempt("old",1)]

    trips = _window_turn(monkeypatch, script)
    assert trips[2][0]["miss"].get("version") == 2 and len(trips[2][1]) == 1
    for ident in ("guess", "old"):
        assert not trips[-1][0][ident].get("executed") and not trips[-1][0][ident].get("pixelsFollow")
    assert len(moving.attempts) == 1 and len(moving.calls) == 2


@pytest.mark.parametrize("overrides", [{"version":1},{"ownerPid":99},{"windowId":True},
                                       {"sourceRect":{"x":0,"y":0,"width":256,"height":192}},{"data":None}])
def test_failed_refresh_never_changes_non_delivery_into_success(moving, overrides):
    initial = moving.read(view="overview")
    moving.project()
    moving.override = overrides
    result = moving.act(initial['version'], action="click", x=9, y=10, after="overview")
    assert len(moving.calls) == 2 and len(moving.attempts) == 1
    assert not result['ok'] and result['executed'] is False and 'version' not in result
    assert not moving.native.observation and not moving.native.projection and moving.project() is None
    assert moving.native.last_input.outcome == "not_sent"


@pytest.mark.parametrize("action", ["click", "scroll"])
def test_pi_and_host_require_new_input_after_a_stale_refusal(driver, pi_window, action):
    driver.fault = "stale"
    versions = []

    def decide(previous, images):
        if not previous:
            return _command("computer_request", application="Test", permissions=["observe", "interact"],
                            view="overview", releaseAtEnd=True)
        if previous.get("executed"):
            assert not images and not previous["verified"]
            return "Dispatched."
        assert previous.get("view") == "overview" and len(images) == 1
        versions.append(previous["version"])
        if previous.get("active"):
            return _command("computer_action", action=action, x=10, y=10, version=previous["version"],
                            after="overview", **({"delta":30} if action == "scroll" else {}))
        assert previous["code"] == "STALE_OBSERVATION" and previous["executed"] is False
        assert previous["verified"] is False and len(versions) == 2
        # This response, not the stale command, chooses the next operation.
        driver.fault = None
        return _command("computer_action", action="key", key="shiftTab", version=previous["version"])

    pi_window.decide_visual = decide
    assert asyncio.run(_answer(REQUEST)) == ["Dispatched."]
    assert len(pi_window.requests) == 4 and versions == [1, 2]
    assert driver("trace") == {"seen":["key"], "stopped":True}


@pytest.mark.parametrize("fault", ["USER_TAKEOVER", "FOCUS_CHANGED"])
def test_takeover_while_refreshing_ends_control(moving, local, monkeypatch, fault):
    host = local[0].host
    original = host.request

    def taken(method, params=None):
        if method == "native.observe" and moving.attempts:
            raise HostError(fault)
        return original(method, params)

    monkeypatch.setattr(host, "request", taken)
    seen = moving.read(view="overview")
    moving.project()
    result = moving.act(seen["version"], action="click", x=10, y=15, after="overview")
    assert result["code"] == fault and not result.get("pixelsFollow")
    assert not moving.native.target and len(moving.attempts) == 1
    assert not moving.native.observation and moving.project() is None


@pytest.mark.parametrize("inline", [False, True])
def test_late_pixels_recover_on_the_next_cue_without_clicking_the_old_one(local, monkeypatch, inline):
    """The first cue has expired. Both policies use only the delivered JPEG to find the new target."""
    import test_cua_dynamic as dynamic

    board = dynamic.MovingBoard("late", seed=19)
    choose = dynamic.Tracker.choose
    misses = []

    def track(tracker, receipt, images):
        if receipt.get("code") == "STALE_OBSERVATION":
            assert receipt["executed"] is False
            misses.append(len(images))
            if images:
                # The new pixels tell the agent where to act. Do not count
                # them as confirmation of the previous, refused input.
                receipt = {**receipt, "code": None}
        decision = choose(tracker, receipt, images)
        if inline and isinstance(decision, tuple) and decision[0] == "computer_action":
            decision[1]["after"] = "overview"
        return decision

    monkeypatch.setattr(dynamic.Tracker, "choose", track)
    tracker, reply = dynamic.exercise(board, local, monkeypatch)
    assert misses == [int(inline)] and board.rejected == 1
    assert board.hits == {1, 2} and tracker.confirmed == 2 and reply == ["Incomplete."]
    assert board.wrong == board.duplicates == 0 and len(board.effects) == 2
    # 25 ms of injected lateness + one decision on the old image + one
    # on the new one. Explicitly asking for a new picture costs another step.
    assert board.cue_lags[0] == 25 + (2 if inline else 3) * board.think_ms
