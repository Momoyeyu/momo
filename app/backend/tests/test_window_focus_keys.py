"""A desktop navigation stroke consumes exactly one published window observation."""
import pytest

from app.core.plugin_host import HostError
from app.services import computer_tools, window_input
from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401


def test_tab_round_trip_uses_one_new_status_per_field(window, monkeypatch):
    keys = ["tab"] * 4 + ["shiftTab"] * 4

    def script(results):
        if not results:
            return [_window_call("0", view="status")]
        step = len(results)
        last = results[str(step - 1)]
        assert last["view"] == "status" and not last["pixelsFollow"]
        if step > 1:
            assert last["executed"] and not last["verified"]
        if step <= len(keys):
            return [_window_call(str(step), "computer_action", action="key",
                                 version=last["version"], key=keys[step - 1], after="status")]

    requests = _window_turn(monkeypatch, script)
    assert len(requests) == 10 and not any(images for _, images in requests)
    assert window.calls[1::2] == [{"action": "key", "key": key} for key in keys]
    assert window.calls[::2] == [{"action": "observe", "view": "status"}] * 9


def test_shift_tab_is_one_stroke_not_a_modifier_interface(window):
    actions = [t["function"] for t in computer_tools.declarations() if t["function"]["name"] == "computer_action"]
    properties = actions[0]["parameters"]["properties"]
    assert "shiftTab" in properties["key"]["enum"] and "modifiers" not in properties
    window.read(view="overview")
    window.project()
    for invalid in ("shift", "shift+tab", "ShiftTab", "tab ", "cmd+enter", "keyDown", 48, ["tab"], None):
        assert window.act(1, action="key", key=invalid)["code"] == "INVALID_OBSERVATION"
    for extra in ("flags", "modifiers", "repeat", "down", "keyCode", "shift"):
        assert window.act(1, action="key", key="shiftTab", **{extra: True})["code"] == "INVALID_OBSERVATION"
    assert window.act(1, action="key", key="shiftTab")["executed"]
    assert window.act(1, action="key", key="tab")["code"] == "STALE_OBSERVATION"
    assert window.calls[1:] == [{"action": "key", "key": "shiftTab"}]


@pytest.mark.parametrize("code", ["ACTION_DENIED", "NATIVE_HELPER_FAILED", "NATIVE_UNAVAILABLE"])
def test_unsupported_reverse_tab_never_falls_back_to_another_key(window, local, monkeypatch, code):
    host = local[0].host
    original = host.request
    sent = []
    catalogs = []

    def deny(method, params=None):
        if method == "native.action":
            sent.append(params["command"])
            raise HostError(code)
        return original(method, params)

    def script(results):
        if "frame" not in results:
            return [_window_call("frame", view="status")]
        if "back" not in results:
            return [_window_call("back", "computer_action", version=1, action="key", key="shiftTab"),
                    _window_call("again", view="status"),
                    _window_call("fallback", "computer_action", version=2, action="key", key="tab")]

    monkeypatch.setattr(host, "request", deny)
    result, _ = _window_turn(monkeypatch, script, catalogs=catalogs)[-1]
    assert result["back"]["code"] == code
    assert result["again"]["code"] == result["fallback"]["code"] == "TOOL_UNAVAILABLE"
    assert sent == [{"action": "key", "key": "shiftTab"}]
    assert not catalogs[-1]


def test_key_not_available_in_text_only_or_selection_mode():
    for mode in ({"text_only": True}, {"select": True, "editing": True}):
        keys = []
        def capture(_name, _desc, props, _required):
            keys.extend(props)
        window_input.declaration(capture, views=True, controls=True, point=True,
                                 **{"text_only": False, **mode})
        assert "key" not in keys
