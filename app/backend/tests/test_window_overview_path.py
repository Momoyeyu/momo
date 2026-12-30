"""Post-action overview crosses the real Pi boundary before any further input."""
import asyncio
import base64
import io

import pytest
from PIL import Image

from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401
from test_pi_window_delivery import REQUEST, _answer, _command, pi_window  # noqa: F401
from test_window_turn_release import install_stop_ack


def _click(ident, version, **options):
    return _window_call(ident, "computer_action", action="click", x=400, y=300, version=version, **options)


def _clicks(window):
    return [item for item in window.calls if isinstance(item, dict) and item["action"] == "click"]


@pytest.mark.parametrize("after", ["changes", "overview"])
@pytest.mark.parametrize("local_change", [False, True], ids=["quiet", "corner"])
def test_readback_cannot_grant_coordinates_beyond_its_own_pixels(window, monkeypatch, after, local_change):
    # A tiny patch in the upper left never covers the second target.
    if local_change:
        window.delta = {"x": 18, "y": 30, "width": 128, "height": 96}

    def script(results):
        if not results:
            return [_window_call("first", view="overview")]
        if "step" not in results:
            return [_window_call("step", "computer_action", action="click", version=results["first"]["version"],
                                 x=40, y=32, after=after)]
        if "second" not in results:
            return [_click("second", results["step"]["version"])]

    requests = _window_turn(monkeypatch, script)
    results, images = requests[2]
    latest = results["step"]
    assert latest["view"] == after and latest["executed"] is True and latest["verified"] is False
    assert results["first"]["superseded"] and not results["first"]["pixelsFollow"]
    assert requests[1][1] == [(512, 384)]
    assert len(requests) == 4 and not requests[3][1]
    assert _clicks(window)[0] == {"action": "click", "x": 80, "y": 64}
    second = requests[-1][0]["second"]
    if after == "changes":
        assert latest["changed"] is local_change
        assert latest["pixelsFollow"] is local_change
        assert images == ([(128, 96)] if local_change else [])
        assert not second["ok"] and len(_clicks(window)) == 1
    else:
        assert latest["pixelsFollow"] and images == [(512, 384)]
        assert latest["version"] != results["first"]["version"]
        assert len(_clicks(window)) == 2 and second["executed"]
        assert _clicks(window)[1] == {"action": "click", "x": 800, "y": 600}


@pytest.mark.parametrize("attempt", ["same-batch", "previous", "expired"])
def test_only_the_just_published_overview_can_authorize_the_next_click(window, monkeypatch, attempt):
    def script(results):
        if not results:
            return [_window_call("first", view="overview")]
        if "step" not in results:
            actions = [_click("step", results["first"]["version"], after="overview")]
            if attempt == "same-batch":
                actions.append(_click("blind", 3))  # Guess even the correct version before delivery.
            return actions
        if "blind" not in results:
            if attempt == "expired":
                window.native.observation["observed"] -= 16
                window.native.projection["observed"] -= 16
            source = "first" if attempt == "previous" else "step"
            return [_click("blind", results[source]["version"])]

    requests = _window_turn(monkeypatch, script)
    receipt = requests[2][0]["step"]
    assert receipt["executed"] and receipt["version"] == 3
    assert requests[-1][0]["blind"]["code"] == "STALE_OBSERVATION"
    assert len(_clicks(window)) == 1


def test_overview_capacity_is_reserved_before_dispatching_the_first_click(window, monkeypatch):
    from app.services import compress, llm

    guard = compress.guard_request
    rejected = []

    def no_room(*args, **kwargs):
        for message in kwargs.get("extra_messages") or ():
            content = message.get("content")
            if isinstance(content, list) and any(part.get("vision_tokens") for part in content):
                rejected.append(len(window.calls))
                raise llm.LlmError("Current turn exceeds the configured context budget")
        return guard(*args, **kwargs)

    def script(results):
        if not results:
            return [_window_call("first", view="overview")]
        if "step" not in results:
            monkeypatch.setattr(compress, "guard_request", no_room)
            version = results["first"]["version"]
            return [_click("step", version, after="overview"), _click("retry", version)]

    results, images = _window_turn(monkeypatch, script)[-1]
    assert rejected and set(rejected) == {1}
    assert results["step"]["code"] == "COMPUTER_CONTEXT_CAPACITY"
    assert not results["retry"].get("executed")
    assert not images and not _clicks(window)


def test_pi_http_uses_the_latest_whole_frame_then_releases_the_window(pi_window, local, monkeypatch):
    """The second target is selected from new pixels sent over HTTP to a scripted provider."""
    install_stop_ack(local, monkeypatch)
    host = local[0].host
    original = host.request
    reads, clicks = [], []

    def request(method, params=None):
        result = original(method, params)
        if method == "native.action":
            command = params["command"]
            clicks.append((params["version"], command["x"], command["y"]))
        if method != "native.observe":
            return result
        reads.append((params["command"]["view"], params.get("version"), params["command"].get("base")))
        image = Image.new("RGB", (320, 240), "red")
        if clicks:
            image.paste("lime", (0, 0, 40, 40))
        data = io.BytesIO()
        image.save(data, "PNG")
        return {**result, "version": 37 if clicks else 11, "sourceWidth": 640, "sourceHeight": 480,
                "data": base64.b64encode(data.getvalue()).decode()}

    def decide(previous, images):
        if not previous:
            return _command("computer_request", application="Test", permissions=["observe", "interact"],
                            view="overview", releaseAtEnd=True)
        if len(clicks) == 2:
            assert previous["executed"] and not previous["verified"] and not images
            return "已点击。"
        assert len(images) == 1 and previous["view"] == "overview" and previous["pixelsFollow"]
        with Image.open(io.BytesIO(base64.b64decode(images[0].split(",")[1]))) as frame:
            assert frame.size == (320, 240)
            red, green, _ = frame.convert("RGB").getpixel((20, 20))
        if not clicks:
            assert red > 220 and green < 30
            return _command("computer_action", action="click", version=previous["version"], x=20, y=20,
                            after="overview")
        assert previous["executed"] and not previous["verified"]
        assert green > 220 and red < 30
        return _command("computer_action", action="click", version=previous["version"], x=300, y=220)

    monkeypatch.setattr(host, "request", request)
    pi_window.decide_visual = decide
    assert asyncio.run(_answer(REQUEST)) == ["已点击。"]
    assert reads == [("overview", None, None)] * 2
    assert clicks == [(11, 40, 40), (37, 600, 440)]
    assert len(pi_window.requests) == 4 and not pi_window.summaries
    assert pi_window.stopped() == 1 and not pi_window.control.target


@pytest.mark.parametrize("failure", ["timeout", "revoked", "cropped", "retargeted", "wrong-type", "bad-bounds"])
def test_failed_post_click_overview_keeps_dispatch_but_disables_further_input(
        local, window, monkeypatch, failure):
    host = local[0].host
    original = host.request
    catalogs = []

    def request(method, params=None):
        result = original(method, params)
        if method != "native.observe" or not _clicks(window):
            return result
        if failure == "timeout":
            raise TimeoutError("NATIVE_TIMEOUT")
        if failure == "revoked":
            window.permissions.consent(False)
        if failure == "cropped":
            result["sourceRect"] = {"x": 0, "y": 0, "width": 640, "height": 480}
        if failure == "retargeted":
            result["windowId"] = 42
        if failure == "wrong-type":
            result["windowId"] = True  # A JSON boolean must not equal window 1.
        if failure == "bad-bounds":
            result["bounds"]["width"] = True
        return result

    def script(results):
        if not results:
            return [_window_call("first", view="overview")]
        if "step" not in results:
            return [_click("step", results["first"]["version"], after="overview"), _click("retry", 3)]

    monkeypatch.setattr(host, "request", request)
    results, images = _window_turn(monkeypatch, script, catalogs=catalogs)[-1]
    receipt = results["step"]
    assert receipt["executed"] and not receipt["verified"] and receipt.get("readback") == "unavailable"
    assert "version" not in receipt and not receipt["pixelsFollow"] and not images
    assert results["retry"]["code"] == "TOOL_UNAVAILABLE" and len(_clicks(window)) == 1
    assert not {"computer_action", "computer_request"}.intersection(catalogs[-1])
