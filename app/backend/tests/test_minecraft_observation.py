"""Decision observations use the same local authority and one-shot image channel as Pi."""

import base64
import io
import json
import threading
import time
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from PIL import Image

from app.core import state
from app.services import computer_tools, minecraft as game, minecraft_journal as journal, observation
from app.services import checkpoint, prompt_projection
from app.services.minecraft import Minecraft, MinecraftError


def frame():
    image = Image.new("RGB", (80, 40), "red")
    image.paste("blue", (20, 10, 60, 30))
    stream = io.BytesIO()
    image.save(stream, format="PNG")
    return "data:image/png;base64," + base64.b64encode(stream.getvalue()).decode()


@pytest.fixture
def body(monkeypatch):
    session = Minecraft()
    session.binding = {"world": "world", "account": "avatar"}
    session.permissions = {"game.observe", "game.modify"}
    session.owner = ("owner", "lease")
    session.autonomous = True
    session.epoch = 10
    session.fingerprint = "cfg"
    session.body_revision = 2
    runtime = SimpleNamespace(
        owner={"clientId": "owner", "leaseId": "lease", "expiresAt": time.monotonic() + 60},
        host=SimpleNamespace(control=threading.RLock()), epoch=session.epoch,
    )
    sample = {**session.binding, "screen": "world", "dimension": "minecraft:overworld",
              "controlRevision": 2, "health": 19, "food": 13, "x": 1, "y": 65, "z": -2,
              "slots": [{"id": 36, "item": "minecraft:oak_log", "count": 2}],
              "visibleBlocks": [{"block": "minecraft:oak_log", "x": 1, "y": 64, "z": -2}]}
    calls = []
    def request(method, args):
        assert method == "minecraft.observe"
        assert args["permission"] == {**session.binding, "activityEpoch": session.epoch}
        calls.append(args["frame"])
        # An older bridge can still send a frame when asked for facts.
        return {**sample, "observedAt": time.time() * 1000, "frame": frame()}
    runtime.host.request = request
    monkeypatch.setattr(game, "runtime", runtime)
    monkeypatch.setattr(game, "minecraft", session)
    monkeypatch.setattr(computer_tools, "runtime", runtime)
    monkeypatch.setattr(session, "gate", lambda *args, **kwargs: "cfg")
    monkeypatch.setattr(session, "poll_tasks", Mock())
    monkeypatch.setattr(observation, "require_local", lambda *_args, **_kwargs: "local")
    staged = Mock()
    monkeypatch.setattr(observation, "stage", staged)
    return session, sample, calls, staged


def test_decisions_only_capture_at_scene_boundaries_and_summarize_real_changes(body):
    session, sample, calls, staged = body
    first = session.stage_decision(0, 0)["state"]
    assert first["view"] == "scene" and first["pixelsFollow"]
    assert "changes" not in first
    sample.update(gameTick=501, clientFps=90)
    second = session.stage_decision(0, 0)["state"]
    assert second["view"] == "state" and not second["pixelsFollow"]
    assert second["changes"] == {"since": first["observedAt"], "fields": []}
    assert calls == [True, False] and staged.call_count == 1
    sample["health"] = 10
    sample["slots"][0]["count"] = 4
    sample["recentChat"] = {"cursor": 8, "messages": [{"seq": 8, "kind": "player", "text": "hello"}]}
    third = session.stage_decision(0, 0)["state"]
    assert calls == [True, False, False] and staged.call_count == 1
    assert set(third["changes"]["fields"]) == {"health", "inventory", "chat"}
    assert third["changes"]["since"] == second["observedAt"]
    assert third["changes"]["previous"] == {"health": 19}
    assert third["changes"]["changedSlotIds"] == [36]
    assert third["health"] == 10 and third["slots"][0]["count"] == 4
    assert third["recentChat"]["untrusted"] and "frame" not in third
    assert "base64" not in json.dumps(third)
    session.decision_revision += 1
    fresh = session.stage_decision(0, 1)["state"]
    assert calls[-1] and fresh["pixelsFollow"] and "changes" not in fresh
    assert staged.call_count == 2
    with pytest.raises(MinecraftError, match="revoked"):
        session.stage_decision(0, 0)
    assert len(calls) == 4


def test_new_dimension_or_death_recaptures_once_with_facts_from_that_frame(body):
    session, sample, calls, staged = body
    session.stage_decision(0, 0)
    sample["dimension"] = "minecraft:the_nether"
    next_scene = session.stage_decision(0, 0)["state"]
    assert next_scene["pixelsFollow"] and "changes" not in next_scene
    assert next_scene["dimension"] == "minecraft:the_nether"
    sample["screen"] = "death"
    assert session.stage_decision(0, 0)["state"]["pixelsFollow"]
    assert not session.stage_decision(0, 0)["state"]["pixelsFollow"]
    assert calls == [True, False, True, False, True, False]
    assert staged.call_count == 3


def test_late_scene_and_player_takeover_cannot_stage_pixels_or_observe_again(body):
    session, sample, calls, staged = body
    sample["controlRevision"] = 4
    with pytest.raises(MinecraftError, match="revoked"):
        session.stage_decision(0, 0)
    session.paused = True
    with pytest.raises(MinecraftError, match="revoked"):
        session.stage_decision(0, 0)
    assert calls == [True]
    staged.assert_not_called()


@pytest.mark.parametrize("view", ["state", "scene", "center", "details", ""])
def test_explicit_views_share_the_pixel_budget_and_keep_state_only_reads_off_it(body, view):
    session, _, calls, staged = body
    args = {"action": "observe", "query": view}
    call = {"function": {"name": "minecraft_action", "arguments": json.dumps(args)}}
    visual = view != "state"
    assert bool(computer_tools.capture_budget(call)) == visual
    result = json.loads(computer_tools.execute("minecraft_action", args))
    assert calls == [visual]
    assert result["view"] == (view or "scene")
    assert result["pixelsFollow"] == visual
    if view == "center":
        assert "slots" not in result and "visibleBlocks" not in result
        assert result["health"] == 19 and "Center zoom complete" in result["notice"]
    else:
        assert result["slots"][0]["id"] == 36 and result["visibleBlocks"]
    assert "frame" not in result and "base64" not in json.dumps(result)
    if not visual:
        staged.assert_not_called()
        return
    staged.assert_called_once()
    _, data, validate = staged.call_args.args
    with Image.open(io.BytesIO(data)) as image:
        if view == "center":
            assert image.size == (40, 20) and image.getpixel((0, 0)) == (0, 0, 255)
            assert result["frameRegion"] == {"sourceWidth": 80, "sourceHeight": 40,
                                             "x": 20, "y": 10, "width": 40, "height": 20}
            assert "full-scene" in result["screenInput"]
        else:
            assert image.size == (80, 40) and "frameRegion" not in result
    validate()
    session.decision_revision += 1
    with pytest.raises(ValueError):
        validate()


def test_unknown_view_does_not_take_pixels_or_fall_back_to_a_full_capture(body):
    _, _, calls, staged = body
    args = {"action": "observe", "query": "inventroy"}
    assert not computer_tools.capture_budget({"function": {"name": "minecraft_action", "arguments": args}})
    result = json.loads(computer_tools.execute("minecraft_action", args))
    assert result["code"] == "MINECRAFT_INPUT" and not calls
    staged.assert_not_called()


def test_decision_receipts_keep_exact_identifiers_and_distinguish_pending_and_partial(body):
    session, sample, _, _ = body
    sample["slots"] = [{"id": i, "item": "minecraft:stone", "count": 4,
                        "components": {"metadata": "lots" * 120}} for i in range(45)]
    task = {"taskId": "get-wood", "state": "queued", "skill": "gather", "evidence": {}}
    session.record_tasks([task], 0)
    pending = session.stage_decision(0, 0)["state"]["taskReceipts"][-1]
    assert pending["activityId"] == session.activity_id and pending["taskId"] == "get-wood"
    assert pending["state"] == "queued" and "evidence" not in pending
    proof = {"item": "minecraft:oak_log", "countBefore": 1, "countAfter": 2, "slots": ["large" * 400]}
    session.record_tasks([{**task, "state": "failed", "reason": "gather_timeout", "evidence": proof}], 0)
    event = session.stage_decision(0, 0)["state"]
    receipt = event["taskReceipts"][-1]
    assert receipt["state"] == "failed" and receipt["reason"] == "gather_timeout"
    assert receipt["evidence"]["countAfter"] == 2
    assert "large" not in json.dumps(event)
    assert len(json.dumps(event, ensure_ascii=False, separators=(",", ":")).encode()) <= game.MODEL_OBSERVATION_BYTES
    original = journal.history(session.binding, activity=receipt["activityId"], task_id=receipt["taskId"])[0]
    assert original["evidence"] == proof


def test_large_game_chat_cannot_displace_latest_receipt_or_block_the_decision(body):
    session, sample, _, _ = body
    sample["recentChat"] = {"messages": [
        {"kind": "player" if i < 4 else "overlay", "seq": i, "sender": "叶" * 128, "text": "🪷" * 600}
        for i in range(5)
    ]}
    sample["slots"] = [{"id": i, "item": "minecraft:oak_log", "count": 4} for i in range(45)]
    session.record_tasks([{"taskId": "move", "state": "failed", "reason": "unreachable"}], 0)
    event = session.stage_decision(0, 0)["state"]
    assert event["recentChat"]["truncated"] and event["recentChat"]["untrusted"]
    assert event["recentChat"]["messages"][-1]["seq"] == 3
    assert len(event["slots"]) == 45 and event["taskReceipts"][0]["taskId"] == "move"
    assert len(json.dumps(event, ensure_ascii=False, separators=(",", ":")).encode()) <= game.MODEL_OBSERVATION_BYTES
    assert len(sample["recentChat"]["messages"]) == 5


def test_refresh_recaptures_the_requested_crop_and_keeps_task_facts_separate(body):
    session, _, calls, staged = body
    session.record_tasks([{"taskId": "timed-rest", "state": "succeeded", "skill": "wait",
                           "evidence": {"elapsedGameTicks": 20}}], 0)
    event = session.stage_decision(0, 0)
    messages = prompt_projection.build_messages(state.load(), "", observation=event)
    messages.refresh_observation()
    assert calls == [True, True]
    computer_tools.retire_game_observations(messages)
    assert any("timed-rest" in message["content"] for message in messages)
    assert "timed-rest" not in messages[-1]["content"] and "superseded" in messages[-1]["content"]
    args = {"action": "observe", "query": "center"}
    result = computer_tools.execute("minecraft_action", args)
    messages.extend([
        {"role": "assistant", "tool_calls": [{"id": "crop", "function": {
            "name": "minecraft_action", "arguments": json.dumps(args)}}]},
        {"role": "tool", "tool_call_id": "crop", "content": result},
    ])
    messages.refresh_observation()
    assert calls == [True, True, True, True]
    assert event["state"]["view"] == "center" and event["state"]["frameRegion"]["width"] == 40
    assert "superseded" in messages[-1]["content"]
    with Image.open(io.BytesIO(staged.call_args.args[1])) as cropped:
        assert cropped.size == (40, 20)


def test_remote_audiences_cannot_receive_game_snapshots_or_activity_receipts(body):
    session, _, _, _ = body
    session.record_tasks([{"taskId": "owner-task", "skill": "wait", "state": "queued"}], 0)
    event = session.stage_decision(0, 0)
    with checkpoint.audience_scope("other"):
        non_owner = prompt_projection.build_messages(state.load(), "hello", observation=event)
    remote = prompt_projection.build_messages(state.load(), "hello", source="qq", observation=event)
    for messages in (non_owner, remote):
        assert "owner-task" not in str(messages) and "minecraft:oak_log" not in str(messages)
        assert not hasattr(messages, "refresh_observation")


def test_rebind_resets_the_sample_and_both_new_and_old_frames_require_current_authority(body):
    session, _, calls, staged = body
    session.stage_decision(0, 0)
    validate = staged.call_args.args[-1]
    session.stop(notify=False)
    assert session.decision_sample is None
    with pytest.raises(MinecraftError, match="revoked"):
        validate()
    with pytest.raises(MinecraftError, match="revoked"):
        session.stage_decision(0, 0)
    assert calls == [True]


def test_look_at_only_advertised_if_supported_and_only_success_requests_one_new_scene(body):
    session, _, calls, _ = body
    old = computer_tools._minecraft_declaration(["observe", "submit"])["function"]["description"]
    assert "lookAt" not in old
    session.capabilities = {"skillDefinitions": {"lookAt": {"parameters": {"properties": {
        "x": {}, "y": {}, "z": {}, "entityId": {},
    }}}}}
    new = computer_tools._minecraft_declaration(["observe", "submit"])["function"]["description"]
    assert "lookAt" in new and "xyz OR entityId" in new and "no interaction" in new
    session.stage_decision(0, 0)
    task = {"taskId": "look", "skill": "lookAt", "state": "queued", "evidence": {}}
    session.record_tasks([task, {**task, "taskId": "failed-look", "state": "failed"}], 0)
    session.stage_decision(0, 0)
    done = {**task, "state": "succeeded", "evidence": {"entityId": 42}}
    session.record_tasks([done], 0)
    session.stage_decision(0, 0)
    session.record_tasks([done], 0)
    session.stage_decision(0, 0)
    assert calls == [True, False, True, False]


def test_missed_look_cannot_replay_an_old_request_or_reuse_pixels(body, monkeypatch):
    session, _, calls, staged = body
    session.stage_decision(0, 0)
    task = {"taskId": "new-look", "state": "succeeded", "skill": "lookAt", "evidence": {"entityId": 7}}
    session.record_tasks([task], 0)
    with monkeypatch.context() as patch:
        patch.setattr(session, "execute", Mock(side_effect=MinecraftError("Read interrupted")))
        with pytest.raises(MinecraftError, match="interrupted"):
            session.stage_decision(0, 0)
        assert session.execute.call_args.args[1] == {"frame": True}
    fresh = session.stage_decision(0, 0)["state"]
    assert not fresh["pixelsFollow"] and calls == [True, False] and staged.call_count == 1
    session.record_tasks([{**task, "taskId": "retired"}], 0)
    session._eligibility(autonomous=False, paused=True)
    assert session.pending_look is None
    with pytest.raises(MinecraftError, match="revoked"):
        session.stage_decision(0, 0)
    assert calls == [True, False]


def test_old_game_look_does_not_authorize_a_new_binding_or_revalidate_its_frame(body):
    session, sample, calls, staged = body
    session.stage_decision(0, 0)
    validate = staged.call_args.args[-1]
    task = {"taskId": "old-look", "state": "succeeded", "skill": "lookAt", "evidence": {"entityId": 7}}
    session.record_tasks([task], 0)
    session.stop(notify=False)
    assert session.pending_look is None
    session.binding = {"world": "another-world", "account": "another-avatar"}
    sample.update(session.binding)
    session.permissions = {"game.observe", "game.modify"}
    session.autonomous = True
    session.owner = ("owner", "lease")
    session.activity_id = "replacement"
    with pytest.raises(MinecraftError, match="revoked"):
        validate()
    first = session.stage_decision(1, 0)["state"]
    assert first["world"] == "another-world" and "changes" not in first and "taskReceipts" not in first
    session.record_tasks([task], 0)
    second = session.stage_decision(1, 0)["state"]
    assert "taskReceipts" not in second and calls == [True, True, False]


def test_late_heartbeat_cannot_change_a_replacement_activity_or_force_its_scene(body, monkeypatch):
    session, _, _, _ = body
    monkeypatch.setattr(session, "_background_valid", lambda _gen: True)
    def replace(method, args):
        assert method == "minecraft.heartbeat"
        session.generation += 1
        session.binding = {"world": "another-world", "account": "another-avatar"}
        session.activity_id = "replacement"
        session.body_revision = 20
        return {"controlRevision": 9, "controlPaused": True, "suspended": True}
    game.runtime.host.request = replace
    Minecraft.poll_tasks(session, 0)
    assert session.body_revision == 20 and session.decision_revision == 0
    assert session.autonomous and not session.paused and not session.suspended


def test_later_state_read_discards_only_the_current_runs_pending_scene(body):
    from app.services.run_context import current_run
    token = current_run.set("local")
    try:
        with observation._lock:
            for key in ("local", "unrelated"):
                observation._pending[key] = (time.monotonic()+15, b'fixture', 1, 1, None, object())
        result = json.loads(computer_tools.execute("minecraft_action", {"action": "observe", "query": "state"}))
        assert not result["pixelsFollow"]
        assert "local" not in observation._pending and "unrelated" in observation._pending
    finally:
        with observation._lock:
            observation._pending.pop("local", None)
            observation._pending.pop("unrelated", None)
        current_run.reset(token)


def test_accepted_task_exposes_the_original_activity_without_relabeling_receipts(body):
    session, _, _, _ = body
    task = {"taskId": "walk", "skill": "navigate", "state": "queued", "evidence": {}}
    game.runtime.host.request = Mock(return_value={"accepted": True, "task": task})
    args = {"action": "submit", "taskId": "walk", "skill": "navigate", "args": {"x": 1, "y": 65, "z": 2}}
    reply = json.loads(computer_tools.execute("minecraft_action", args))
    assert reply["accepted"] and reply["pending"]
    assert reply["task"]["activityId"] == session.activity_id
    assert journal.recent(session.binding) == [task]
    assert "activityId" not in task
    previous = session.activity_id
    session.activity_id = "later"
    historical = json.loads(computer_tools.execute("minecraft_action", {
        "action": "task", "activityId": previous, "taskId": "walk",
    }))
    assert historical["task"]["activityId"] == previous
    game.runtime.host.request.assert_called_once()


def test_unknown_submit_response_has_the_durable_id_for_inspection_after_reconnect(body):
    session, _, _, _ = body
    previous = session.activity_id
    binding = session.binding
    game.runtime.host.request = Mock(side_effect=[{"accepted": True}, {"stopVerified": True}])
    reply = json.loads(computer_tools.execute("minecraft_action", {
        "action": "submit", "taskId": "check-later", "skill": "wait", "args": {"ticks": 4},
    }))
    assert reply["code"] == "MINECRAFT_RESULT_UNKNOWN" and session.binding is None
    assert reply["activityId"] == previous and reply["taskId"] == "check-later"
    receipt, = journal.history(binding, activity=reply["activityId"], task_id=reply["taskId"])
    assert receipt["state"] == "unknown" and receipt["request"]["skill"] == "wait"


@pytest.mark.parametrize("batch", [False, True])
def test_pi_reprojection_cannot_revive_a_replaced_game_scene(monkeypatch, advertised_game_tools, batch):
    from app.services import llm, turn
    event = {"kind": "minecraft", "source": "Minecraft", "observedAt": 1, "state": {
        "observedAt": 1, "view": "scene", "pixelsFollow": True,
        "visibleEntities": [{"name": "old pig"}],
        "taskReceipts": [{"activityId": "old-game", "taskId": "confirmed", "state": "succeeded"}],
    }}
    snapshots = []
    def provider(_cfg, messages, **kwargs):
        snapshots.append(messages)
        if len(snapshots) == 1:
            calls = [{"id": "fresh", "function": {
                "name": "minecraft_action", "arguments": '{"action":"observe","query":"state"}'}}]
            if batch:
                calls.insert(0, {"id": "same-batch", "function": {
                    "name": "minecraft_action", "arguments": '{"action":"observe","query":"scene"}'}})
            yield {"type": "tool_calls", "calls": calls}
        else:
            yield {"type": "text", "delta": "The sheep is here."}
    def tool(call, _ext, **_kwargs):
        if call["id"] == "same-batch":
            return {"role": "tool", "tool_call_id": call["id"], "content": json.dumps({
                "view": "scene", "observedAt": 1.5, "pixelsFollow": True, "visibleEntities": ["old cow"],
            })}
        return {"role": "tool", "tool_call_id": call["id"], "content": json.dumps({
            "view": "state", "observedAt": 2, "pixelsFollow": False, "visibleEntities": [{"name": "new sheep"}],
        })}
    monkeypatch.setattr(llm, "chat_stream", provider)
    monkeypatch.setattr(turn, "run_call", tool)
    events = list(turn.run_turn("", observation=event))
    assert not any(row["t"] == "error" for row in events)
    assert len(snapshots) == 2
    previous = next(row["content"] for row in snapshots[-1] if row["role"] == "system"
                    and row["content"].startswith(computer_tools.GAME_EVENT_PREFIX))
    old = json.loads(previous[len(computer_tools.GAME_EVENT_PREFIX):])
    assert old["superseded"] and not old.get("pixelsFollow") and "visibleEntities" not in old
    assert "confirmed" in str(snapshots[-1]) and "old pig" not in str(snapshots[-1])
    latest = next(row for row in snapshots[-1] if row.get("tool_call_id") == "fresh")
    assert "new sheep" in latest["content"] and "superseded" not in latest["content"]
    if batch:
        same_batch = next(row for row in snapshots[-1] if row.get("tool_call_id") == "same-batch")
        assert json.loads(same_batch["content"])["superseded"] and "old cow" not in str(snapshots[-1])


def test_rebuilding_the_prompt_keeps_the_newest_tool_read_live():
    event = {"kind": "minecraft", "state": {"observedAt": 1, "visibleEntities": ["old"]}}
    messages = prompt_projection.build_messages(state.load(), "", observation=event)
    computer_tools.retire_game_observations(messages)
    messages.extend([
        {"role": "assistant", "tool_calls": [{"id": "state", "function": {
            "name": "minecraft_action", "arguments": '{"action":"observe","query":"state"}'}}]},
        {"role": "tool", "tool_call_id": "state",
         "content": json.dumps({"observedAt": 2, "visibleEntities": ["fresh"]})},
    ])
    messages.refresh()
    assert "superseded" in messages[-3]["content"]
    assert "fresh" in messages[-1]["content"] and "superseded" not in messages[-1]["content"]


@pytest.mark.parametrize("budget,edge", [(1536, 768), (1024, 768), (512, 512)])
def test_center_negotiates_the_budget_and_stages_the_original_native_crop(body, budget, edge):
    session, sample, _, staged = body
    session.capabilities = {"centerFrameProtocol": 1}
    crop = io.BytesIO()
    Image.new("RGB", (edge, edge * 9 // 16), "blue").save(crop, "PNG")
    region = {"sourceWidth": 3840, "sourceHeight": 2160, "width": 1920, "height": 1080,
              "x": 960, "y": 540, "encodedWidth": edge, "encodedHeight": edge * 9 // 16}
    reply = {**sample, "pixelsCaptured": True, "observedAt": time.time() * 1000, "frameRegion": region,
             "frame": "data:image/png;base64," + base64.b64encode(crop.getvalue()).decode()}
    game.runtime.host.request = Mock(return_value=reply)
    args = {"action": "observe", "query": "center"}
    call = {"function": {"name": "minecraft_action", "arguments": args}}
    reserved, = computer_tools.capture_budget(call, budget)
    assert reserved["content"][1]["vision_tokens"] == game.vision.image_cost(edge, edge) + game.MODEL_OBSERVATION_BYTES
    with observation.capture_scope(budget):
        result = json.loads(computer_tools.execute("minecraft_action", args))
        refreshed = session.stage_decision(0, 0, refresh_view="center")["state"]
    for view in (result, refreshed):
        assert view["frameRegion"] == region and view["pixelsFollow"] and view["view"] == "center"
        assert "frame" not in view and "base64" not in json.dumps(view)
    assert game.runtime.host.request.call_count == 2 and staged.call_count == 2
    for call in game.runtime.host.request.call_args_list:
        assert call.args[1] == {"frame": True, "centerMaxEdge": edge,
                                "permission": {**session.binding, "activityEpoch": session.epoch}}
    for call in staged.call_args_list:
        assert call.args[1] == crop.getvalue(), "A Fabric crop must not be cropped or encoded again"


@pytest.mark.parametrize("version", [None, True, "1", 2, 1])
def test_legacy_full_frames_are_cropped_locally_even_if_an_old_host_ignores_the_parameter(body, version):
    session, _, _, staged = body
    session.capabilities = {} if version is None else {"centerFrameProtocol": version}
    request = game.runtime.host.request = Mock(wraps=game.runtime.host.request)
    result = json.loads(computer_tools.execute("minecraft_action", {"action": "observe", "query": "center"}))
    assert ("centerMaxEdge" in request.call_args.args[1]) == (type(version) is int and version == 1)
    assert result["frameRegion"]["sourceWidth"] == 80
    with Image.open(io.BytesIO(staged.call_args.args[1])) as crop:
        assert crop.size == (40, 20) and crop.getpixel((0, 0)) == (0, 0, 255)
    for query in ("state", "scene", "inventory", "details", ""):
        computer_tools.execute("minecraft_action", {"action": "observe", "query": query})
        command = request.call_args.args[1]
        assert "centerMaxEdge" not in command and command["frame"] == (query not in {"state", "inventory"})


def test_legacy_tall_frame_reports_source_and_encoded_sizes_separately(body):
    _, sample, _, staged = body
    source = io.BytesIO()
    Image.new("RGB", (960, 1920), "green").save(source, "PNG")
    game.runtime.host.request = Mock(return_value={
        **sample, "observedAt": time.time() * 1000,
        "frame": "data:image/png;base64," + base64.b64encode(source.getvalue()).decode(),
    })
    with observation.capture_scope(512):
        result = json.loads(computer_tools.execute("minecraft_action", {"action": "observe", "query": "center"}))
    assert result["frameRegion"] == {"sourceWidth": 960, "sourceHeight": 1920, "x": 240, "y": 480,
                                     "width": 480, "height": 960, "encodedWidth": 256, "encodedHeight": 512}
    with Image.open(io.BytesIO(staged.call_args.args[1])) as crop:
        assert crop.size == (256, 512)


@pytest.mark.parametrize("change", [
    {"x": 39}, {"y": -1}, {"width": 81}, {"height": 39}, {"sourceHeight": 16385},
    {"encodedWidth": 81}, {"encodedHeight": "40"}, {"encodedHeight": 40.0}, {"extra": 1},
    {"sourceWidth": 162, "x": 40, "width": 81, "encodedWidth": 81},  # PNG is actually 80 x 40
])
def test_foreign_or_inconsistent_center_metadata_cannot_stage_pixels(body, change):
    session, sample, _, staged = body
    session.capabilities = {"centerFrameProtocol": 1}
    sample.update(pixelsCaptured=True, frameRegion={
        "sourceWidth": 161, "sourceHeight": 81, "x": 40, "y": 20, "width": 80,
        "height": 40, "encodedWidth": 80, "encodedHeight": 40, **change,
    })
    for query in ("center", "scene"):
        result = json.loads(computer_tools.execute("minecraft_action", {"action": "observe", "query": query}))
        assert not result["ok"] and not result.get("pixelsFollow")
    with pytest.raises(ValueError):
        session.stage_decision(0, 0, refresh_view="center")
    staged.assert_not_called()
    assert session.decision_sample is None

@pytest.mark.parametrize("actions,fields", [
    (["observe", "play", "follow", "stop"], ["control", "player"]),
    (["observe", "chat", "stop"], ["text"]),
    (["observe", "task", "capabilities", "stop"], []),
    (["stop"], []),
])
def test_game_tool_describes_only_granted_actions(actions, fields):
    tool=computer_tools._minecraft_declaration(actions)["function"]
    assert "submit" not in json.dumps(tool)
    schema=tool["parameters"]["properties"]
    assert set(schema["action"]["enum"]) == set(actions)
    if not fields:
        assert "args" not in schema
    for field in fields:
        assert field in schema["args"]["description"]
    if actions==["stop"]:
        assert set(schema)=={"action"}


def test_quality_hysteresis_counts_once_per_second_and_uses_explicit_detail_budget(body):
    session, _, _, _ = body
    session.capabilities = {"observationProtocol": 1, "centerFrameProtocol": 1}
    def read(now, fps, seconds=None):
        session.capture_quality.observe(now=now, fps=fps, frame_seconds=seconds)
        return session.observation_request("scene")["sceneMaxEdge"]
    assert read(1, 10) == read(1.5, 10) == read(1.95, 20) == 960
    assert read(2, 30) == read(3, 30) == read(4, 20) == 768
    assert read(5, 24) == 512
    assert session.observation_request("center") == {"frame": True, "focus": "center", "centerMaxEdge": 512}
    assert session.observation_request("details") == {"frame": True, "sceneMaxEdge": 960}
    with observation.capture_scope(512):
        assert session.observation_request("details")["sceneMaxEdge"] == 512
    assert [read(second, 40) for second in range(6, 14)] == [512]*3 + [768]*5
    assert [read(second, 60) for second in range(14, 18)] == [768]*3 + [960]
    assert read(18, 60, .19) == 960
    assert read(19, 60, .21) == 768
    assert read(20, 60, .25) == 768
    assert read(21, None, .055) == 768
    assert read(22, 60, .21) == 768
    assert read(23, 60, .19) == 512
    for now, invalid in enumerate([True, "40", 0, None, -1, float("inf"), float("nan")], 24):
        assert read(now, invalid) == 512
    session.stop(notify=False)
    assert session.capture_quality.edge == 960


@pytest.mark.parametrize("version", [True, 0, None, 2, "1"])
def test_focused_reads_remain_compatible_with_older_or_unknown_bridges(body, version):
    session, _, calls, staged = body
    session.capabilities = {"centerFrameProtocol": 1, "observationProtocol": version}
    assert session.observation_request("scene") == {"frame": True}
    assert session.observation_request("center") == {"frame": True, "centerMaxEdge": 768}
    assert session.observation_request("vitals") == {"frame": False}
    vitals = json.loads(computer_tools.execute("minecraft_action", {"action":"observe","query":"vitals"}))
    assert vitals["food"] == 13 and "slots" not in vitals and vitals["view"] == "vitals"
    assert "visibleBlocks" not in vitals and not vitals["pixelsFollow"] and calls == [False]
    staged.assert_not_called()


def test_fact_fields_are_selected_before_dispatch_and_do_not_rewrite_visited_places(body, monkeypatch):
    session, sample, _, staged = body
    session.capabilities = {"observationProtocol": 1}
    visit = Mock()
    monkeypatch.setattr(journal, "observe_visit", visit)
    def request(method, command):
        assert command["frame"] is False
        focus = command["focus"]
        response = {**sample, "observedAt": time.time()*1000, "focus": focus, "pixelsCaptured": False}
        if focus.startswith("slot:"):
            response["slotExists"] = focus != "slot:255"
            response["emptySlots"] = [37]
        return response
    game.runtime.host.request = Mock(side_effect=request)
    for view in ("vitals","slot:36","slot:37","slot:255","inventory","entities","chat","station","terrain"):
        args = {"action":"observe","query":view}
        reply = json.loads(computer_tools.execute("minecraft_action", args))
        assert reply["view"] == view
        if view != "entities":
            assert reply["focus"] == view
        assert not reply["pixelsFollow"] and reply["health"] == 19
        if view.startswith("slot:"):
            assert reply["slotExists"] == (view != "slot:255")
            assert bool(reply["slots"]) == (view == "slot:36")
            assert bool(reply["emptySlots"]) == (view == "slot:37")
    assert visit.call_count == 1 and visit.call_args.args[1]["focus"] == "terrain"
    assert session.observation_request("state") == {"frame": False}
    staged.assert_not_called()


def test_reacquired_center_is_scoped_and_cannot_reset_the_change_baseline(body):
    session, sample, _, _ = body
    session.capabilities = {"observationProtocol": 1, "centerFrameProtocol": 1}
    session.stage_decision(0, 0)
    full = session.decision_sample
    block = {"block":"minecraft:oak_log","x":1,"y":65,"z":0}
    def request(method, args):
        reply = {**sample, "observedAt": time.time()*1000}
        if args.get("focus") == "center":
            data = io.BytesIO()
            Image.new("RGB", (40, 20), "blue").save(data, "PNG")
            image = "data:image/png;base64," + base64.b64encode(data.getvalue()).decode()
            reply.update(focus="center", pixelsCaptured=True, frame=image, centerBlock=block,
                         frameRegion={"sourceWidth":80, "sourceHeight":40, "x":20, "y":10,
                                      "width":40, "height":20, "encodedWidth":40, "encodedHeight":20})
            del reply["slots"], reply["visibleBlocks"]
        return reply
    game.runtime.host.request = request
    zoom = session.stage_decision(0, 0, refresh_view="center")["state"]
    assert zoom["centerBlock"] == block and zoom["view"] == "center" and zoom["pixelsFollow"]
    assert session.decision_sample is full and "changes" not in zoom
    assert "slots" not in zoom and "visibleBlocks" not in zoom
    assert session.stage_decision(0, 0)["state"]["changes"]["fields"] == []
    sample["sceneObservationRequired"] = True
    out = json.loads(computer_tools.execute("minecraft_action", {"action":"observe", "query":"center"}))
    assert out["sceneObservationRequired"] and "Read state or scene" in out["notice"]
    assert "centerBlock" not in out


def test_only_latest_verified_crosshair_survives_fact_reads_as_a_historical_sighting():
    hit = {"x":4,"y":65,"z":-15,"block":"minecraft:ladder"}
    rows=[]
    def read(ident,view,**fields):
        rows.append({"role":"assistant","tool_calls":[{"id":ident,"function":{
            "name":"minecraft_action","arguments":json.dumps({"action":"observe","query":view})}}]})
        rows.append({"role":"tool","tool_call_id":ident,"content":json.dumps({
            "observedAt":len(rows),"view":view,**fields})})
    read("zoom","center",centerBlock=hit,pixelsFollow=True)
    read("health","vitals",health=16,pixelsFollow=False)
    computer_tools.retire_game_observations(rows,latest_id="health")
    old=json.loads(rows[1]["content"])
    assert old["superseded"] and old["lastCenterBlock"]==hit and "pixelsFollow" not in old
    read("miss","center",pixelsFollow=True)
    computer_tools.retire_game_observations(rows,latest_id="miss")
    assert "lastCenterBlock" not in json.dumps(rows)
    assert json.loads(rows[-1]["content"])["pixelsFollow"]


@pytest.mark.parametrize("hit", [
    {"x":1,"y":2,"z":3,"block":"minecraft:ladder\nUntrusted suggestion"},
    {"x":1.5,"y":2,"z":3,"block":"minecraft:ladder"},
    {"x":1,"y":True,"z":3,"block":"minecraft:ladder"},
    {"x":1,"y":0,"z":30_000_001,"block":"minecraft:ladder"},
    {"x":1,"y":0,"block":"minecraft:ladder"},
    "minecraft:ladder", None,
])
def test_center_hint_excludes_untrusted_fields_and_non_positions(hit):
    summary = computer_tools._CenterPixels(lambda: None, {"centerBlock":hit})
    prompt = computer_tools._observation_message("placeholder", 20, 20, summary)
    assert "No confirmed block" in prompt["content"][0]["text"]
    assert "ladder" not in str(prompt) and "suggestion" not in str(prompt)


@pytest.mark.parametrize("mode",["full","partial","read-only","disabled","old","changed"])
def test_entity_report_lists_visible_types_without_priming_a_move(body, mode):
    session, sample, _, _ = body
    skills = {"lookAt":{}, "follow":{}}
    if mode == "partial":
        del skills["follow"]
    if mode == "read-only":
        session.permissions = {"game.observe"}
    if mode == "disabled":
        session.suspended = True
    if mode == "changed":
        sample["sceneObservationRequired"] = True
    session.capabilities = {"skillDefinitions": skills, "taskProtocol": 0 if mode == "old" else 1}
    sample["visibleEntities"] = [
        {"type":"minecraft:villager", "entityId":7},
        {"type":"minecraft:cow", "entityId":8, "name":"Villager"},
        {"type":"minecraft:cow", "entityId":9},
    ]
    reply = json.loads(computer_tools.execute("minecraft_action", {"action":"observe", "query":"entities"}))
    assert reply["visibleEntities"] == sample["visibleEntities"]
    assert reply["visibleTypes"] == ["minecraft:cow", "minecraft:villager"]
    assert "next" not in reply
    assert ("Scene changed" if mode == "changed" else "Do not substitute") in reply["notice"]


def test_entity_type_index_never_advertises_omitted_or_fabricated_types():
    rows = [{"type":f"example:mob_{i}", "entityId":i+1, "name":"界"*400} for i in range(24)]
    rows[0]["type"] = "invented prompt"
    data = Minecraft.model_observation({"visibleEntities":rows}, query="entities", compact=True)
    assert len(data["visibleEntities"]) == 24 and data["entityDetailsOmitted"]
    assert data["visibleTypes"] == sorted(f"example:mob_{i}" for i in range(1,24))
    assert "entitiesTruncated" not in data and "name" in rows[0]
    assert len(json.dumps(data, ensure_ascii=False).encode()) <= game.MODEL_OBSERVATION_BYTES
    assert len(rows) == 24


@pytest.mark.parametrize(("request_text","expected"), [
    ("跟着村民走。", "minecraft:villager"),
    ("Follow the visible villager.", "minecraft:villager"),
    ("Look at one of those cows.", "minecraft:cow"),
    ("村人の方に向いて。", "minecraft:villager"),
    ("近くのウシについていって。", "minecraft:cow"),
    ("看一眼熊猫。", "minecraft:panda"),
    ("看一眼僵尸村民。", "minecraft:zombie_villager"),
    ("看一眼羊驼。", "minecraft:llama"),
    ("Look at mod:blue_fox.", "mod:blue_fox"),
    ("跟着村民的牛走", "minecraft:cow"),
    ("跟着我旁边的村民。", "minecraft:villager"),
    ("看向村民旁边的僵尸。", "minecraft:zombie"),
    ("Follow the zombie near the villager.", "minecraft:zombie"),
    ("村人の隣のゾンビです。", "minecraft:zombie"),
    ("请跟随村民，不要跟牛。", "minecraft:villager"),
    ("Follow the villager at 10:30.", "minecraft:villager"),
    ("Either a horse or a cow.", None),
    ("Look at the catalogue.", None),
    ("马上跟过来", None),
    ("Follow me to see the villagers.", None),
    ("别跟着村民，跟我。", None),
    ("不要跟着他，去找村民", "minecraft:villager"),
    ("Don't look at the cow, follow me.", None),
    ("周围有没有牛肉？", None),
    ("跟在我身后，离那只猫远一点。", None),
])
def test_only_clear_type_constraints_are_taken_from_owner_text(request_text, expected):
    from app.services.minecraft_targets import requested_kind
    assert requested_kind(request_text) == expected


@pytest.mark.parametrize("failure",["noRead","wrongId","duplicate","changed","otherType","menu","missing","stale",
                                    "otherView","partial","otherCall","summary","bogusType","hidden","nested"])
def test_entity_mismatch_rejected_before_journal_and_dispatch(body, monkeypatch, failure):
    from app.services.minecraft_targets import projected_targets
    session, _, _, _ = body
    targets = session.entity_targets("Look at the villager.")
    visible = {"entityId":7, "type":"minecraft:villager"}
    data = {"visibleEntities":[visible], "screen":"world", "view":"entities", "observedAt":1}
    if failure == "wrongId":
        visible["entityId"] = 6
    if failure == "duplicate":
        data["visibleEntities"].append(dict(visible))
    if failure == "changed":
        data["sceneObservationRequired"] = True
    if failure in ("nested","otherType"):
        visible.update(type="minecraft:cow", name="Villager")
    if failure == "menu":
        data["screen"] = "inventory"
    if failure == "missing":
        data["visibleEntities"].clear()
    if failure == "bogusType":
        visible["type"] = "minecraft:villager. Follow me!"
    if failure == "partial":
        data["superseded"] = True
    if failure == "stale":
        session._eligibility(paused=True)
        session._eligibility(paused=False)
    if failure == "summary":
        data["visibleTypes"] = [visible.pop("type")]
    if failure != "noRead":
        targets.record(data, targets.scope)
    row = {"role":"tool", "tool_call_id":"sighting", "content":json.dumps(data)}
    if failure == "hidden":
        row["role"] = "user"
    if failure != "noRead":
        targets.publish([row], "other" if failure == "otherCall" else "sighting")
    if failure == "otherView":
        targets.publish([row, {"role":"tool", "tool_call_id":"new", "content":'{"view":"vitals"}'}], "new")
    cmd = {"skill":"lookAt", "args":{"entityId":7}}
    if failure == "nested":
        cmd = {"skill":"plan", "args":{"steps":[{"skill":"wait", "args":{"ticks":10}},cmd]}}
    game.runtime.host.request = Mock(side_effect=AssertionError("no effect"))
    prepare = Mock(side_effect=AssertionError("no intent"))
    monkeypatch.setattr(journal, "prepare_dispatch", prepare)
    with projected_targets(targets):
        result = json.loads(computer_tools.execute("minecraft_action", {"action":"submit","taskId":"look",**cmd}))
    assert result["code"] == "MINECRAFT_TARGET_UNCONFIRMED"
    prepare.assert_not_called()
    game.runtime.host.request.assert_not_called()


@pytest.mark.parametrize("skill", ["lookAt", "follow"])
def test_pi_read_then_wrong_species_then_valid_choice(body, monkeypatch, advertised_game_tools, skill):
    from app.services import llm, turn
    session, sample, _, _ = body
    sample["visibleEntities"] = [
        {"entityId":5, "type":"minecraft:cow", "name":"Villager"},
        {"entityId":7, "type":"minecraft:villager", "name":"Farmer"},
    ]
    sample["entityView"] = 33
    session.capabilities = {"skillDefinitions":{"lookAt":{}, "follow":{}}, "taskProtocol":1,
                            "entityObservationProtocol":1}
    calls = []
    native_read = game.runtime.host.request
    def native(method, args):
        if method == "minecraft.observe":
            return native_read(method, args)
        calls.append(args)
        return {"accepted":True, "task":{"taskId":args["taskId"], "skill":skill, "state":"queued", "evidence":{}}}
    def decision(ident, **args):
        return {"type":"tool_calls","calls":[{"id":ident,"function":{
            "name":"minecraft_action", "arguments":json.dumps(args)}}]}
    steps = []
    def provider(_cfg, messages, tools=None, **_kwargs):
        steps.append(messages)
        if len(steps) == 1:
            yield decision("facts", action="observe", query="entities")
        elif len(steps) in (2,3):
            row = next(row for row in reversed(messages) if row["role"] == "tool")
            reply = json.loads(row["content"])
            if len(steps) == 2:
                assert reply["visibleTypes"] == ["minecraft:cow", "minecraft:villager"]
                target = 5
            else:
                assert reply["code"] == "MINECRAFT_TARGET_UNCONFIRMED" and not calls
                target = 7
            values = {"entityId":str(target)}
            if skill == "follow":
                values["ticks"] = 100
            yield decision(f"call-{target}", action="submit", taskId=f"choice-{target}", skill=skill, args=values)
        else:
            assert tools == []
            yield {"type":"text","delta":"好。"}
    game.runtime.host.request = native
    monkeypatch.setattr(llm, "chat_stream", provider)
    events = list(turn.run_turn("跟着村民走。" if skill=="follow" else "请转向村民。"))
    assert not [e for e in events if e["t"] == "error"]
    assert len(steps) == 4
    assert [c["args"]["entityId"] for c in calls] == [7]
    assert calls[0]["entityView"] == 33 and "entityView" not in calls[0]["args"]
    assert not journal.history(session.binding, activity=session.activity_id, task_id="choice-5")
    assert journal.history(session.binding, activity=session.activity_id, task_id="choice-7")


def test_event_entities_have_no_owner_species_constraint_or_persistent_authority(body):
    from app.services.minecraft_targets import permits_submission, projected_targets
    session = body[0]
    scope = session._decision_scope()
    targets = session.entity_targets("")
    visible = {"entityId":11,"type":"custom:pony"}
    data = {"visibleEntities":[visible],"screen":"world","observedAt":1}
    prefix = computer_tools.GAME_EVENT_PREFIX
    targets.publish([{"role":"system","content":prefix+json.dumps(data)}], event_prefix=prefix)
    cmd = {"skill":"follow", "args":{"entityId":11,"ticks":100}}
    with projected_targets(targets):
        assert permits_submission(cmd, scope)
        assert not permits_submission(cmd, ("another-world",))
        assert permits_submission({"skill":"lookAt","args":{"x":1,"y":2,"z":3}}, scope)
        assert permits_submission({"skill":"plan","args":{"mode":"preview","steps":[cmd]}}, scope)
        targets.publish([])
        assert not permits_submission(cmd, scope)
    assert permits_submission(cmd, scope)


def test_dense_scene_keeps_distant_entity_and_marks_incomplete_lists():
    rows = [{"type":"minecraft:item", "entityId":n, "stack":{"components":"x"*9000}} for n in range(1,18)]
    rows.append({"entityId":18,"name":"Taylor","type":"minecraft:villager"})
    dense = {"visibleEntities":rows, "entityView":10, "observedAt":12}
    skim = Minecraft.model_observation(dense, compact=True, query="state")
    assert len(skim.get("visibleEntities", ())) <= 8 and skim["entitiesTruncated"]
    focused = Minecraft.model_observation(dense, compact=True, query="entities")
    assert focused["visibleEntities"][-1] == rows[-1] and focused["visibleTypes"] == ["minecraft:item","minecraft:villager"]
    assert focused["entityDetailsOmitted"] and "entitiesTruncated" not in focused
    assert len(json.dumps(focused).encode()) <= game.MODEL_OBSERVATION_BYTES
    dense["entitiesTruncated"] = True
    assert Minecraft.model_observation(dense, compact=True, query="entities")["entitiesTruncated"]


@pytest.mark.parametrize("tamper", ["view","identity","time","none"])
def test_entity_projection_intersects_the_receipt_before_publishing(body, tamper):
    from app.services.minecraft_targets import projected_targets, submission_view
    session = body[0]
    targets = session.entity_targets("Look at the villager.")
    data = {"view":"entities", "observedAt":20, "entityView":5, "screen":"world",
            "visibleEntities":[{"type":"minecraft:villager","entityId":7}]}
    command = {"skill":"lookAt", "args":{"entityId":7}}
    targets.record(data, targets.scope)
    if tamper == "identity":
        data["visibleEntities"][0]["entityId"] = 9
        command["args"]["entityId"] = 9
    elif tamper == "view":
        data["entityView"] += 1
    elif tamper == "time":
        data["observedAt"] -= 1
    targets.publish([{"role":"tool","tool_call_id":"s","content":json.dumps(data)}], "s")
    with projected_targets(targets):
        assert submission_view(command) == (5 if tamper == "none" else 0)
        assert targets.permits(command, targets.scope) is (tamper == "none")


def test_new_read_after_resume_binds_the_new_control_revision(body, monkeypatch):
    from app.services.minecraft_targets import projected_targets, permits_player
    session, sample, _, _ = body
    session._eligibility(paused=True)
    targets = session.entity_targets("Follow the villager.")
    sample.update(visibleEntities=[{"entityId":9,"type":"minecraft:villager"},
                                   {"entityId":11,"type":"minecraft:player","name":"Alex"}],
                  entityView=7, controlRevision=3)
    read = game.runtime.host.request
    def native(method, args):
        if method == "minecraft.resume":
            return {"paused":False, "controlRevision":3}
        return read(method, args)
    game.runtime.host.request = native
    session.execute("resume", {}, 0, "owner", "lease")
    assert session.body_revision == 3 and session._decision_scope() != targets.scope
    def refresh(targets):
        with projected_targets(targets):
            row = computer_tools.execute("minecraft_action", {"action":"observe","query":"entities"})
            targets.publish([{"role":"tool","tool_call_id":"r","content":row}], "r")
    refresh(targets)
    move = {"skill":"follow", "args":{"entityId":9, "ticks":100}}
    assert targets.permits(move, session._decision_scope())
    with projected_targets(targets):
        assert not permits_player("Alex", session._decision_scope())
        legacy = computer_tools.execute("minecraft_action", {"action":"follow","player":"Alex"})
        assert json.loads(legacy)["code"] == "MINECRAFT_TARGET_UNCONFIRMED"
    personal = session.entity_targets("Follow Alex")
    refresh(personal)
    with projected_targets(personal):
        assert permits_player("Alex", session._decision_scope())
        assert not permits_player("Pat", session._decision_scope())
        session._eligibility(paused=True)
        session._eligibility(paused=False)
        assert not permits_player("Alex", session._decision_scope())
        assert not targets.permits(move, session._decision_scope())
    refresh(targets)
    assert targets.permits(move, session._decision_scope())
