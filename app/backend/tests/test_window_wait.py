"""Bounded, event-driven waits stay on the one window and current desktop visit."""
import pytest

from app.services import computer_tools
from test_live_window import live
from test_local_computer_attention import local, window, _window_call, _window_turn


def begin(live, monkeypatch, *, enabled=True, version=1):
    live.enter(enabled)
    original = live.host.request

    def request(method, params=None):
        result = original(method, params)
        if method == "native.start":
            result["changeWaitProtocol"] = version
        return result

    monkeypatch.setattr(live.host, "request", request)
    live.start()
    return next(t["function"]["parameters"]["properties"] for t in computer_tools.declarations()
                if t["function"]["name"] == "computer_observe")


@pytest.mark.parametrize("wait, changed", [(50, False), (1000, False), (275, True)])
def test_one_wait_returns_the_first_change_or_an_unchanged_receipt(live, monkeypatch, wait, changed):
    fields = begin(live, monkeypatch)
    assert fields["waitMs"] == {"type":"integer", "minimum":50, "maximum":1000}
    if changed:
        live.window.delta = {"x":0, "y":0, "width":328, "height":224}

    def script(results):
        if not results:
            return [_window_call("before", view="overview")]
        if "wait" not in results:
            return [_window_call("wait", view="changes", version=results["before"]["version"], waitMs=wait)]

    requests = _window_turn(monkeypatch, script)
    assert len(requests) == 3
    receipts, images = requests[-1]
    assert images == ([(328,224)] if changed else [])
    assert receipts["wait"]["changed"] is changed
    assert receipts["before"]["superseded"]
    assert live.reads()[-1]["command"] == {"action":"observe", "view":"changes",
                                           "base":receipts["before"]["version"], "waitMs":wait}
    assert len(live.reads()) == 2 and not any(m == "native.action" for m,_ in live.calls)


@pytest.mark.parametrize("enabled,version",[(False,1),(True,0),(True,True),(True,"1")])
def test_legacy_or_unapproved_never_arms_a_watch(live, monkeypatch, enabled, version):
    fields = begin(live, monkeypatch, enabled=enabled, version=version)
    assert "waitMs" not in fields
    initial = live.window.read(view="overview")
    live.window.project()
    assert live.window.read(view="changes", version=initial["version"], waitMs=500)["ok"] is False
    assert len(live.reads()) == 1


@pytest.mark.parametrize("args", [
    {"view":"overview","waitMs":500}, {"view":"status","waitMs":100},
    {"view":"changes","version":1,"waitMs":49}, {"view":"changes","version":1,"waitMs":1001},
    {"view":"changes","version":1,"waitMs":True}, {"view":"changes","version":1,"waitMs":100.5},
    {"view":"changes","version":1,"waitMs":"300"}, {"view":"changes","version":2,"waitMs":300},
    {"view":"changes","version":1,"waitMs":None},
])
def test_invalid_or_stale_wait_never_broadens_to_a_new_capture(live, monkeypatch, args):
    begin(live, monkeypatch)
    assert live.window.read(view="overview")["pixelsFollow"]
    live.window.project()
    assert live.window.read(**args)["ok"] is False and len(live.reads()) == 1
