"""A horizontal wheel uses the same scoped pixel authority as a vertical one."""
import asyncio
import itertools

import pytest

from app.services import computer_tools
from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401
from test_pi_window_delivery import REQUEST, _answer, _command, pi_window  # noqa: F401
from test_window_host_evidence import driver  # noqa: F401


def fields():
    return next((t["function"]["parameters"]["properties"] for t in computer_tools.declarations()
                 if t["function"]["name"] == "computer_action"), {})


def test_scroll_axis_needs_an_interactive_binding_and_typed_host_protocol(window, local, monkeypatch):
    runtime, native, *_ = local
    request = runtime.host.request

    def reply(name, params=None):
        body = request(name, params)
        if name == "native.start":
            body.update(observationProtocol=1, horizontalScrollProtocol=protocol)
        return body

    monkeypatch.setattr(runtime.host, "request", reply)
    for protocol, interact in itertools.product((0, 1, 1.0, True, 2, "1", None), (False, True)):
        native.stop()
        native.start(1, 12, ["observe", "interact"] if interact else ["observe"], None, None)
        supported = type(protocol) is int and protocol == 1 and interact
        assert ("axis" in fields()) == supported
        if supported:
            assert fields()["axis"]["enum"] == ["vertical", "horizontal"]
        if interact and not supported:
            seen = window.read(view="overview")
            window.project()
            reply_body = window.act(seen["version"], action="scroll", x=10, y=20, delta=-40, axis="horizontal")
            assert reply_body["code"] == "INVALID_OBSERVATION"
        native.text_only = True
        assert "axis" not in fields()
        native.text_only = False
    assert not [c for c in window.calls if isinstance(c, dict) and c["action"] == "scroll"]


@pytest.mark.parametrize("axis,delta", [("horizontal",-768),("horizontal",768),("vertical",30),(None,-30)])
def test_scrolling_is_one_use_and_in_published_coordinates(window, monkeypatch, axis, delta):
    window.native.can_horizontal_scroll = True
    window.delta = {"x":100, "y":60, "width":100, "height":120}
    options = {"axis":axis} if axis is not None else {}

    def script(results):
        if not results:
            return [_window_call("base",view="overview")]
        if "crop" not in results:
            return [_window_call("crop",view="changes",version=results["base"]["version"])]
        if "wheel" not in results:
            def scroll(name,x):
                return _window_call(name,"computer_action",action="scroll",x=x,y=10,delta=delta,
                                    version=results["crop"]["version"],**options)
            return [scroll("outside",100),scroll("wheel",40),scroll("repeat",40)]

    results = _window_turn(monkeypatch,script)[-1][0]
    assert results["outside"]["code"] == "INVALID_COORDINATE"
    assert results["wheel"]["executed"] is True and not results["wheel"]["verified"]
    assert results["repeat"]["code"] == "STALE_OBSERVATION"
    assert [c for c in window.calls if c["action"]=="scroll"] == [
        dict(action="scroll",x=70,y=35,delta=delta,**options)
    ]


def test_no_diagonal_momentum_or_guessed_center(window):
    window.native.can_horizontal_scroll = True
    seen = window.read(view="overview")
    window.project()
    scroll = dict(action="scroll", x=10, y=12, delta=-40, axis="horizontal")
    for override in ({"delta":0},{"delta":True},{"delta":769},{"delta":1.5},{"axis":"horizontal "},
                     {"axis":False},{"axis":None},{"axis":["vertical"]},{"deltaX":12},{"momentum":True}):
        assert window.act(seen["version"], **(scroll|override))["code"]=="INVALID_OBSERVATION"
    for key in ("x","y","delta"):
        result = window.act(seen["version"], **{k:v for k,v in scroll.items() if k!=key})
        assert result["code"] == "INVALID_OBSERVATION"
    assert len(window.calls)==1


def test_horizontal_scroll_reaches_the_negotiated_js_host_once(driver, pi_window):
    def decide(previous, images):
        if not previous:
            return _command("computer_request", application="Test", permissions=["observe","interact"],
                            view="overview",releaseAtEnd=True)
        if previous.get("active"):
            assert len(images)==1
            return _command("computer_action", action="scroll", axis="horizontal", x=15, y=20,
                            version=previous["version"], delta=-88, after="overview")
        assert previous["executed"] and not previous["verified"] and len(images)==1
        return "Scrolled."

    pi_window.decide_visual=decide
    assert asyncio.run(_answer(REQUEST))==["Scrolled."]
    assert driver("trace")=={"seen":["scroll_horizontal"],"stopped":True}
