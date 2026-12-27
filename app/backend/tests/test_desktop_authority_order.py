"""Synthetic delivery schedules. Never open an application or a model channel."""
from itertools import permutations, product

import pytest

from app.core import runtime_link
from app.services import computer as cm, coordinator as co


@pytest.fixture
def desktop(monkeypatch):
    core, camera, watches = co.Coordinator(), cm.Computer(), []
    core.started, core.mode = True, "meeting"
    for module in (cm, co):
        monkeypatch.setattr(module, "runtime", core)
    monkeypatch.setattr(cm, "computer", camera)
    monkeypatch.setattr(cm, "native_desktop", lambda: False)
    monkeypatch.setattr(cm.activity_lifecycle, "desktop_visit_changed", lambda _: None)
    monkeypatch.setattr(cm.activity_lifecycle, "stop_game", lambda _: None)
    monkeypatch.setattr(co.phone_events, "changed", lambda _: None)
    monkeypatch.setattr(runtime_link, "publish", lambda _, payload: watches.append(payload["active"]))
    monkeypatch.setattr(core, "_persist_attention_policy", lambda: None)
    monkeypatch.setattr(core, "_release_held", lambda: None)
    monkeypatch.setattr(core, "_external_running", lambda: False)
    monkeypatch.setattr(core, "snapshot", lambda: {})

    def reset():
        core.owner = dict(clientId="owner", leaseId="old", expiresAt=float("inf"))
        core.epoch += 1
        core.controls.clear()
        core.focus = False
        camera.set_presence("owner", "old", "pet", 1, False)
        watches.clear()

    return core, camera, watches, reset


def test_focus_stops_live_access_and_consumes_inflight_allows(desktop):
    core, camera, watches, reset = desktop
    for order in permutations(("allow", "follow", "speed", "focus_on", "focus_off", "retry")):
        if order.index("focus_off") < max(order.index("allow"), order.index("focus_on")):
            continue
        reset()
        for command in order:
            if command.startswith("focus"):
                core.control("owner", "old", command, command)
            elif command in ("allow", "retry"):
                result = camera.set_presence("owner", "old", "pet", 2, True)
                if core.focus:
                    assert result["observation"] is False, order
            else:
                try:
                    if command == "follow":
                        camera.set_presence("owner", "old", "pet", 3, True, True, "balanced", 2)
                    else:
                        camera.set_presence("owner", "old", "pet", 4, True, True, "fast", 2)
                except cm.ComputerError:
                    assert not camera.pet_visit().observation, order
            if core.focus:
                assert not camera.pet_visit().observation, order
        assert not camera.pet_visit().observation and not camera.pet_visit().live_window, order
        expected = [] if order.index("focus_on") < min(order.index("allow"), order.index("retry")) else [True, False]
        assert watches == expected, order
        assert camera.set_presence("owner", "old", "pet", 5, True)["observation"], order


def test_delayed_commands_never_rearm_or_mutate_a_replacement(desktop):
    core, camera, _, reset = desktop
    for order in permutations(("revoke", "replace", "allow", "speed", "handoff")):
        if order.index("replace") < order.index("revoke"):
            continue
        for reconnect, speed_revision in product((False, True), (4, 7)):
            reset()
            camera.set_presence("owner", "old", "pet", 2, True)
            camera.set_presence("owner", "old", "pet", 3, True, True, "fast", 2)
            withdrawn = False
            replacement = None
            for command in order:
                if command == "revoke":
                    camera.set_presence("owner", "old", "pet", 5, False)
                    withdrawn = True
                elif command == "replace":
                    if reconnect:
                        core.epoch += 1
                        core.owner = dict(clientId="other", leaseId="fresh", expiresAt=float("inf"))
                    camera.set_presence(core.owner["clientId"], core.owner["leaseId"], "pet", 6, True)
                    replacement = camera.pet_visit()
                    if not reconnect:
                        # A delayed copy of the withdrawal belongs to grant
                        # 2. It cannot retire the already-confirmed grant 6.
                        camera.set_presence("owner", "old", "pet", 5, False)
                elif command == "handoff":
                    camera.hand_back("old", 2)
                    withdrawn = True
                else:
                    try:
                        if command == "allow":
                            camera.set_presence("owner", "old", "pet", 2, True)
                        else:
                            camera.set_presence("owner", "old", "pet", speed_revision, True, True, "deliberate", 2)
                    except (cm.ComputerError, co.CoordinationError):
                        assert withdrawn, order
                current = camera.pet_visit()
                if replacement:
                    assert current is replacement and current.observation and not current.live_window, order
                elif withdrawn:
                    assert not current.observation and not current.live_window, order


def test_focus_during_native_retirement_never_reports_a_successful_allow(desktop, monkeypatch):
    core, camera, watches, reset = desktop
    reset()

    def switch_during_retirement(visit):
        if visit.observation:
            core.control("owner", "old", "focus", "focus_on")

    monkeypatch.setattr(cm.activity_lifecycle, "desktop_visit_changed", switch_during_retirement)
    with pytest.raises(cm.ComputerError):
        camera.set_presence("owner", "old", "pet", 2, True)
    assert not camera.pet_visit().observation and watches == [True, False]
