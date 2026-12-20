"""Exercise a real coordinator and Pi against one synthetic, non-posting window."""

from __future__ import annotations

import base64
from contextlib import contextmanager
from dataclasses import replace
import io
import json
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.contracts.errors import HostError
from app.core import state
from app.services import app_permissions, computer_tools, game_window, native_control
from app.services.coordinator import current_run
from app.services.turn_context import build_turn_context
from test_local_computer_attention import local, _window_call, _window_turn


def invoke(name, **args):
    return json.loads(computer_tools.execute(name, args))


def read(**args):
    return invoke("computer_observe", **args)


def move(version, **args):
    return invoke("computer_action", action="game", version=version, movement="forward", **args)


def publish():
    return computer_tools.project([], state.load()["settings"]["llm"])


@contextmanager
def turn(runtime):
    runtime.prepare_local("owner", "lease")
    with runtime.run("window-run", client="owner", lease="lease"):
        token = current_run.set("window-run")
        try:
            yield
        finally:
            computer_tools.discard_observation()
            current_run.reset(token)


@pytest.fixture
def game(local, monkeypatch):
    runtime, native, screen, policy, _ = local
    native.stop()
    target = dict(
        windowId=7,
        ownerPid=11,
        bundleId="dev.momo.minecraft.java",
        name="java",
        path="/private/java/bin/java",
        title="Minecraft 1.21.8 - Untrusted Title",
        gameInstance=base64.b64encode(bytes(32)).decode(),
    )
    probe = SimpleNamespace(
        target=target,
        native=native,
        runtime=runtime,
        screen=screen,
        policy=policy,
        commands=[],
        version=0,
        caps=dict(gameInputProtocol=1, observationProtocol=1, screenPermission=True, inputPermission=True),
        hints=dict.fromkeys(game_window.EVIDENCE, True),
        interrupt=False,
    )
    canvas = io.BytesIO()
    Image.new("RGB", (1024, 768), "green").save(canvas, "PNG")

    def host(method, params=None):
        probe.commands.append((method, params))
        if method == "native.targets":
            return {**probe.caps, "targets": [dict(target)]}
        if method == "native.start":
            return {**probe.caps, "bindingId": "fixture", "active": True}
        if method == "native.stop":
            return {"stopped": True}
        assert params["bindingId"] == "fixture"
        command = params["command"]
        if method == "native.action":
            assert "version" not in command
            assert params["version"] == probe.version
            if probe.interrupt:
                raise HostError("GAME_INPUT_INTERRUPTED")
            return dict(executed=True, privateDetail="discard")
        assert method == "native.observe"
        view = command.get("view", "window")
        probe.version += 1
        result = {
            **probe.hints,
            **target,
            "view": view,
            "version": probe.version,
            "sourceWidth": 1024,
            "sourceHeight": 768,
            "bounds": dict(x=5, y=5, width=1024, height=768),
        }
        if view == "changes":
            result.update(changed=False)
        elif view != "status":
            result.update(data=base64.b64encode(canvas.getvalue()).decode())
            if view == "region":
                result.update(sourceRect=command["region"])
        return result

    monkeypatch.setattr(runtime.host, "request", host)

    def choices():
        return native.targets(purpose="minecraft")["targets"]

    def start(*, write=True, selection=None, lease="lease"):
        choice = choices()[0]["selection"] if selection is None else selection
        return native.start(
            7,
            11,
            ["observe", "interact"] if write else ["observe"],
            "owner",
            lease,
            purpose="minecraft",
            selection=choice,
        )

    probe.choices, probe.start = choices, start
    probe.actions = lambda: [v["command"] for k, v in probe.commands if k == "native.action"]
    yield probe
    native.stop()


def test_discovery_never_starts_or_discloses_the_executable(game):
    (selected,) = game.choices()
    assert set(selected) == {"selection", "windowId", "ownerPid", "name", "title"}
    assert selected["name"] == "Minecraft"
    assert [method for method, _ in game.commands] == ["native.targets"]
    result = game.start(selection=selected["selection"])
    assert result["purpose"] == "minecraft"
    assert not {"path", "bundleId", "gameInstance"} & result["target"].keys()
    assert game.commands[-1][1]["gameInstance"] == game.target["gameInstance"]
    assert not game.native.game_tickets
    game.native.stop()
    with pytest.raises(ValueError):
        game.start(selection=selected["selection"])
    assert game.native.game_status() is None


@pytest.mark.parametrize(
    "kind",
    [
        "changed-pid",
        "changed-window",
        "changed-instance",
        "changed-path",
        "changed-policy",
        "changed-meeting",
        "expired",
        "old-host",
        "blocked",
        "blocked-alias",
        "browser",
        "fabric-busy",
        "malformed",
        "invalid-purpose",
        "service-only",
    ],
)
def test_mismatched_grants_never_reach_start(game, kind, monkeypatch):
    t = game.choices()[0]["selection"]
    if kind == "changed-instance":
        game.target["gameInstance"] = base64.b64encode(b"Y" * 32).decode()
    if kind == "changed-path":
        game.target["path"] += ".other"
    if kind == "changed-pid":
        game.target["ownerPid"] += 1
    if kind == "changed-window":
        game.target["windowId"] += 1
    if kind == "changed-policy":
        game.policy.block("elsewhere.test", "test", True)
    if kind == "changed-meeting":
        game.runtime.owner["leaseId"] = "new"
    if kind == "expired":
        game.native.game_tickets[t] = replace(game.native.game_tickets[t], until=0)
    if kind == "old-host":
        game.caps.pop("gameInputProtocol")
    if kind in ("blocked", "blocked-alias"):
        if kind == "blocked-alias":
            game.target["bundleId"] = "net.java.openjdk.java"
        game.policy.block(game_window.JAVA_ID, "Minecraft", True)
        assert game.choices() == []
    if kind == "browser":
        game.policy.consent(True, "browser")
        game.target["bundleId"] = "com.apple.safari"
        assert game.choices() == []
    if kind == "fabric-busy":
        monkeypatch.setattr(native_control.activity_lifecycle, "occupied", lambda *args: True)
    if kind == "malformed":
        game.target["gameInstance"] = "wrong"
        assert game.choices() == []
    with pytest.raises(ValueError):
        if kind == "invalid-purpose":
            game.native.targets("browser", purpose="minecraft")
        elif kind == "service-only":
            game.native.start(7, 11, ["observe"], None, None, purpose="minecraft", selection=t)
        else:
            game.start(selection=t, lease=game.runtime.owner["leaseId"])
    assert not game.native.target and "native.start" not in [method for method, _ in game.commands]


def test_generation_checked_stop_cannot_clear_a_later_grant(game):
    first = game.start()
    game.native.stop(game_generation=first["generation"])
    second = game.start(write=False)
    with pytest.raises(ValueError):
        game.native.stop(game_generation=first["generation"])
    assert game.native.game_status()["permissions"] == ["game.observe"]
    assert not game.native.stop(game_generation=second["generation"])["active"]


def test_os_permission_is_required_only_for_the_requested_capability(game):
    game.caps["inputPermission"] = False
    with pytest.raises(app_permissions.SystemPermissionRequired) as caught:
        game.start()
    assert caught.value.missing == ["input"]
    assert game.start(write=False)["active"]
    assert game.native.game_status()["mode"] == "window"
    game.native.stop()
    game.caps["screenPermission"] = False
    with pytest.raises(app_permissions.SystemPermissionRequired):
        game.choices()


@pytest.mark.parametrize("write", [True, False])
def test_only_local_owner_can_read_and_no_grant_expansion_is_offered(game, write):
    game.start(write=write)
    with turn(game.runtime):
        declarations = computer_tools.declarations()
        names = {row["function"]["name"] for row in declarations}
        assert names == {"computer_observe", "computer_release"} | ({"computer_action"} if write else set())
        assert computer_tools.declarations("qq") == []
        assert "Untrusted Title" not in json.dumps(declarations)
        prompt = str(build_turn_context("meeting", owner=True))
        assert "computer_observe" in prompt and "Untrusted Title" not in prompt
        assert "hidden by a menu" in prompt and "time of day" in prompt
        assert "computer_observe" not in str(build_turn_context("qq", owner=False))
        if write:
            schema = next(i for i in declarations if i["function"]["name"] == "computer_action")
            assert schema["function"]["parameters"]["properties"]["action"]["enum"] == ["game"]
        for name in (
            "computer_request",
            "computer_targets",
            "screen_observe",
            "minecraft_goal",
            "minecraft_action",
        ):
            assert invoke(name).get("ok") is False
        assert not any(method == "native.screen" for method, _ in game.commands)
        with pytest.raises(ValueError):
            game.native.frame("owner", "lease")
        view = read()
        assert view["pixelsFollow"] and view["view"] == "overview"
        assert (
            not {"windowId", "ownerPid", "path", "gameInstance", "title", "bounds", "bundleId", "data"}
            & view.keys()
        )
        assert publish()
        for action in ["click", "type", "key", "scroll", "focus"]:
            assert not invoke("computer_action", action=action, version=view["version"])["ok"]
        if not write:
            assert move(view["version"])["code"] == "INTERACTION_NOT_GRANTED"
        assert game.actions() == []


@pytest.mark.parametrize(
    "args",
    [
        {"durationMs": 79},
        {"durationMs": 901},
        {"durationMs": True},
        {"movement": "sprint"},
        {"movement": []},
        {"dy": -121},
        {"dx": 241},
        {"dx": 1.0},
        {"jump": 1},
        {"jump": "yes"},
        {"version": 0},
        {"version": True},
        {"text": "w"},
        {"ownerPid": 1},
        {"purpose": "minecraft"},
        {"action": "type"},
        {"movement": "none"},
    ],
)
def test_invalid_action_is_rejected_before_dispatch(args):
    with pytest.raises(ValueError):
        game_window.pulse({"action": "game", "version": 1, "movement": "forward", **args})


def test_pi_reads_moves_then_verifies_on_a_fresh_step(game, monkeypatch):
    game.start()

    def plan(results):
        if "seen" not in results:
            return [_window_call("seen")]
        if "step" not in results:
            return [
                _window_call(
                    "step",
                    "computer_action",
                    version=results["seen"]["version"],
                    action="game",
                    movement="forward",
                    dx=6,
                    jump=True,
                )
            ]
        if "verified" not in results:
            return [_window_call("verified", view="changes", version=results["seen"]["version"])]

    with turn(game.runtime):
        requests = _window_turn(monkeypatch, plan)
    assert [size for _, size in requests] == [[], [(512, 384)], [], []]
    assert requests[2][0]["step"] == {
        "executed": True,
        "verified": False,
        "notice": "Observe again to check the effect in game.",
    }
    assert requests[3][0]["verified"]["changed"] is False
    assert game.actions() == [dict(action="game", movement="forward", jump=True, durationMs=280, dx=6, dy=0)]


def test_unseen_same_batch_and_replayed_versions_are_not_authority(game, monkeypatch):
    game.start()

    def plan(results):
        if "seen" not in results:
            return [
                _window_call("seen"),
                _window_call("blind", "computer_action", action="game", movement="left", version=1),
            ]

    with turn(game.runtime):
        requests = _window_turn(monkeypatch, plan)
        assert requests[-1][0]["blind"].get("code") == "STALE_OBSERVATION"
        assert game.actions() == []
        view = read(view="window")
        assert publish()
        assert move(view["version"])["executed"]
        assert move(view["version"]).get("code") == "STALE_OBSERVATION"
    assert len(game.actions()) == 1


@pytest.mark.parametrize("key", game_window.EVIDENCE)
def test_missing_visual_or_input_evidence_never_authorizes_motion(game, key):
    game.start()
    game.hints[key] = False
    with turn(game.runtime):
        view = read()
        assert publish()
        assert move(view["version"])["code"] == "STALE_OBSERVATION"
    assert not game.actions()


@pytest.mark.parametrize("view", ["status", "region", "changes", "locate"])
def test_non_scene_read_retires_the_previous_actionable_frame(game, view):
    game.start()
    with turn(game.runtime):
        first = read()["version"]
        assert publish()
        args = {"version": first} if view in ("region", "changes") else {}
        if view == "region":
            args.update(x=12, y=10, width=40, height=32)
        if view == "locate":
            args.update(query="Settings")
        again = read(view=view, **args)
        publish()
        assert move(first)["code"] == "STALE_OBSERVATION"
        if "version" in again:
            assert move(again["version"])["code"] == "STALE_OBSERVATION"
    assert not game.actions()


@pytest.mark.parametrize("cause", ["takeover", "age", "meeting", "consent", "release", "unpublished"])
def test_revocation_and_ambiguous_effects_win_over_a_late_reply(game, cause):
    game.start()
    with turn(game.runtime):
        result = read()
        version = result["version"]
        if cause != "unpublished":
            assert publish()
        if cause == "takeover":
            game.interrupt = True
            assert move(version)["code"] == "GAME_INPUT_INTERRUPTED"
            game.interrupt = False
            version = read()["version"]
            assert publish()
        if cause == "age":
            game.native.observation["observed"] -= 16
        if cause == "meeting":
            game.runtime.owner["leaseId"] = "new-meeting"
        if cause == "consent":
            game.policy.consent(False)
        if cause == "release":
            game.native.stop()
        assert not move(version)["ok"]
    assert len(game.actions()) == (1 if cause == "takeover" else 0)


def test_desktop_api_requires_user_scope_and_works_without_a_fabric_install(game, monkeypatch):
    from app.api import minecraft, native_control as endpoint
    from app.main import app

    monkeypatch.setenv("MOMO_DESKTOP_TOKEN", "a" * 64)
    monkeypatch.setattr("app.api.app_permissions.native_desktop", lambda: True)
    monkeypatch.setattr(game_window, "owner_exited", lambda pid: False)
    monkeypatch.setattr(endpoint, "native_control", game.native)
    monkeypatch.setattr(minecraft.mods, "integration_root", lambda key: None)
    headers = {"x-momo-token": "a" * 64, "origin": "momo://app"}
    root = "/api/computer/native/"
    with TestClient(app) as client:
        query = {"plugin": "computer", "purpose": "minecraft"}
        assert (
            client.post(root + "targets", headers={"x-momo-token": "a" * 64}, json=query).status_code == 403
        )
        (choice,) = client.post(root + "targets", headers=headers, json=query).json()["targets"]
        start = {**query, **choice, "clientId": "owner", "leaseId": "lease", "permissions": ["observe"]}
        assert client.post(root + "start", headers=headers, json=start).json()["active"]
        current = client.get("/api/minecraft/status", headers=headers).json()
        assert current["mode"] == "window" and current["permissions"] == ["game.observe"]
        assert "gameInstance" not in json.dumps(current)
        stop = {"purpose": "minecraft", "generation": current["generation"]}
        assert client.post(root + "stop", headers=headers, json=stop).json()["active"] is False
        assert client.get("/api/minecraft/status", headers=headers).json() == {
            "available": False,
            "active": False,
        }


def test_window_sharing_excludes_background_desktop_capture_and_direct_frame_requests(game):
    from app.services.computer import ComputerError

    game.start(write=False)
    with pytest.raises(ComputerError, match="attention"):
        game.screen.desktop_frame()
    with pytest.raises(ComputerError, match="attention"):
        game.screen.start("Screen", shared=False)
    assert not any(method in ("native.screen", "computer.start") for method, _ in game.commands)
    game.native.stop()
    assert game.screen.gate() is not None


@pytest.mark.parametrize(
    "reason", ["TARGET_GONE", "APP_IDENTITY_CHANGED", "TARGET_HIDDEN", "SCREEN_PERMISSION_REQUIRED"]
)
def test_loss_of_the_real_window_retires_the_binding(game, monkeypatch, reason):
    game.start()
    original = game.runtime.host.request

    def request(method, params=None):
        if method == "native.observe":
            raise HostError(reason)
        return original(method, params)

    monkeypatch.setattr(game.runtime.host, "request", request)
    with turn(game.runtime):
        assert read()["code"] == reason
        assert game.native.game_status() is None
        assert game.commands[-1][0] == "native.stop"


def test_lease_replaced_while_host_is_starting_cannot_publish_the_window(game, monkeypatch):
    original = game.runtime.host.request

    def request(method, params=None):
        result = original(method, params)
        if method == "native.start":
            game.policy.consent(False)
        return result

    monkeypatch.setattr(game.runtime.host, "request", request)
    with pytest.raises(ValueError):
        game.start()
    assert not game.native.target
    assert game.commands[-1][0] == "native.stop"


def test_release_inside_pi_does_not_expand_the_remaining_turn_to_the_desktop(game, monkeypatch):
    from app.services import llm, turn as turns

    names = []

    def provider(_cfg, messages, **kwargs):
        names.append({row["function"]["name"] for row in kwargs["tools"]})
        if len(names) == 1:
            yield {"type": "tool_calls", "calls": [_window_call("release", "computer_release")]}
        else:
            yield {"type": "text", "delta": "Stopped."}

    game.start()
    monkeypatch.setattr(llm, "chat_stream", provider)
    with turn(game.runtime):
        events = list(turns.run_turn("Stop sharing.", run_id=current_run.get()))
    assert not [e for e in events if e["t"] == "error"], events
    assert "computer_release" in names[0] and not (names[1] & computer_tools.NAMES)
    assert not game.native.target


@pytest.mark.parametrize("write", [False, True])
def test_wait_for_the_player_is_offered_only_with_movement_and_still_needs_pixels(game, write):
    game.start(write=write)
    with turn(game.runtime):
        tool = next(t["function"] for t in computer_tools.declarations() if t["function"]["name"] == "computer_observe")
        assert ("ready" in tool["parameters"]["properties"]["view"]["enum"]) == write
        assert ("ready" in build_turn_context("meeting", owner=True)) == write
        assert not read(view="ready", durationMs=900).get("pixelsFollow")
        assert not read(view="overview", waitForGame=True).get("pixelsFollow")
        before = len(game.commands)
        item = read(view="ready")
        if not write:
            assert item["ok"] is False and len(game.commands) == before
            return
        assert item["view"] == "overview" and item["pixelsFollow"] is True
        assert game.commands[-1][1]["command"] == {
            "action": "observe", "view": "overview", "waitForGame": True,
        }
        # An unseen reply can never become input by waiting.
        assert move(item["version"])["code"] == "STALE_OBSERVATION"
        game.hints["appFrontmost"] = False
        item = read(view="ready")
        assert publish()
        assert move(item["version"])["code"] == "STALE_OBSERVATION"
        assert not game.actions()


def test_pi_can_wait_then_inspect_move_once_and_check_the_change(game, monkeypatch):
    game.start()

    def plan(results):
        if "scene" not in results:
            return [_window_call("scene", view="ready")]
        if "step" not in results:
            return [_window_call("step", "computer_action", action="game", movement="forward",
                                 version=results["scene"]["version"])]
        if "check" not in results:
            return [_window_call("check", view="changes", version=results["scene"]["version"])]

    with turn(game.runtime):
        requests = _window_turn(monkeypatch, plan)
    assert [sizes for _, sizes in requests] == [[], [(512, 384)], [], []]
    assert len(game.actions()) == 1
    assert [p["command"].get("waitForGame") for m, p in game.commands if m == "native.observe"] == [True, None]
    assert requests[-1][0]["check"]["changed"] is False



def test_renderer_status_retires_exited_game_without_screenshots(game, monkeypatch):
    first = game.start()
    game.commands.clear()
    from app.api import minecraft as api
    monkeypatch.setattr(api.mods, "integration_root", lambda *a: None)
    monkeypatch.setattr(game_window, "owner_exited", lambda pid: False)
    assert api.status()["generation"] == first["generation"]
    assert not game.commands

    seen = []
    monkeypatch.setattr(game_window, "owner_exited", lambda pid: seen.append(pid) or True)
    assert api.status() == {"available": False, "active": False}
    assert seen == [11]
    assert game.native.game_status() is None
    assert [m for m, _ in game.commands] == ["native.stop"]
    assert api.status() == {"available": False, "active": False}
    assert seen == [11]


def test_exit_of_old_client_cannot_cancel_a_new_binding(game, monkeypatch):
    game.start()
    def replace_client(pid):
        game.native.stop()
        game.target["ownerPid"] = 12
        game.native.start(7, 12, ["observe"], "owner", "lease",
                          purpose="minecraft", selection=game.choices()[0]["selection"])
        return True

    monkeypatch.setattr(game_window, "owner_exited", replace_client)
    assert game.native.refresh_game_status()["sessionId"] == "window-7-12"
    assert game.native.game_status()["permissions"] == ["game.observe"]


@pytest.mark.parametrize("missing", [False, True])
def test_exit_checks_are_metadata_only_and_require_positive_evidence(monkeypatch, missing):
    import os
    def probe(pid, sig):
        assert (pid, sig) == (555, 0)
        raise ProcessLookupError() if missing else PermissionError()
    monkeypatch.setattr(os, "kill", probe)
    monkeypatch.setattr(game_window, "_process_probe_available", True)
    assert game_window.owner_exited(555) is missing
    for invalid in (True, -2, 0, 2**35, "555"):
        assert not game_window.owner_exited(invalid)
    monkeypatch.setattr(game_window, "_process_probe_available", False)
    assert not game_window.owner_exited(555)


def test_game_chat_does_not_require_a_spoken_preamble_for_every_read(game):
    from app.services import prompt_projection
    cfg = state.load()
    cast = {"avatarId": "momo-k1"}
    ordinary = prompt_projection.build_messages(cfg, "Hi", cast)
    game.start()
    active = prompt_projection.build_messages(cfg, "Look", cast)
    assert "first say in one sentence" in ordinary[0]["content"]
    assert "first say in one sentence" not in active[0]["content"]
    assert "without narrating" in active[0]["content"]
    assert "Minecraft" in str(active)
    assert "minecraft_action" not in str(active)
    assert "# Performance direction" in active[0]["content"]
    assert "Example lines" not in active[0]["content"]
    game.native.stop()
    active.refresh()
    assert active[0]["content"] == ordinary[0]["content"]
