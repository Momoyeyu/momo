"""Game receipts wake the owning renderer. The monitor alone schedules renewals."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.services import minecraft as game
from app.services import minecraft_journal as journal
from tests.test_minecraft_tasks import setup


@pytest.fixture
def body(monkeypatch):
    session, runtime = setup()
    session.autonomous = True
    runtime.active = runtime.presentation = None
    runtime.queue = []
    runtime.interrupt_hold = False
    clock = SimpleNamespace(now=100.0)
    session.last_decision = clock.now - 3
    clock.monotonic = clock.time = lambda: clock.now
    runtime.owner["expiresAt"] = 1000
    publish = Mock()
    monkeypatch.setattr(game, "runtime", runtime)
    monkeypatch.setattr(game, "time", clock)
    monkeypatch.setattr(game.runtime_link, "publish", publish)
    monkeypatch.setattr(session, "_background_valid", lambda gen: gen == session.generation)
    monkeypatch.setattr(session, "gate", lambda *_a, **_k: "cfg")
    return session, runtime, clock, publish


def task(state, ident="private-task", **extra):
    return dict(taskId=ident, skill="navigate", state=state,
                evidence={"arrived": True} if state == "succeeded" else {}, **extra)


def test_notify_only_committed_terminal_or_new_blockage_and_coalesce_batch(body):
    session, _, _, publish = body
    def after_commit(topic, payload):
        assert journal.history(session.binding, activity=session.activity_id)
        assert topic == "minecraft.decision" and set(payload) == {"generation", "revision"}
        assert all(type(value) is int for value in payload.values())
    publish.side_effect = after_commit
    for state in ("queued", "running", "paused", "running"):
        session.record_tasks([task(state, reason="paused" if state == "paused" else "")], 0)
    assert not session.decision_needed
    publish.assert_not_called()
    for ticks in range(4):
        session.record_tasks([task("running", progress={"phase":"blocked", "ticks":ticks})], 0)
    publish.assert_called_once_with("minecraft.decision", {"generation":0, "revision":1})
    batch = [task("failed", reason="defense_blocked"), task("succeeded", "other")]
    session.record_tasks(batch, 0)
    session.record_tasks(batch, 0)
    assert publish.call_count == 2
    publish.assert_called_with("minecraft.decision", {"generation":0, "revision":2})
    assert session.status()["wakeRevision"] == 2
    assert session.claim_decision(0, "owner", "lease")
    assert not session.claim_decision(0, "owner", "lease")


def test_manual_takeover_wins_over_earlier_task_in_same_packet(body):
    session, _, _, publish = body
    session.record_tasks([task("succeeded"), task("cancelled", "control", reason="manual_takeover")], 0)
    assert session.paused and not session.autonomous and not session.decision_needed
    publish.assert_not_called()


@pytest.mark.parametrize("condition", ["old_generation", "old_activity", "paused", "suspended", "read_only"])
def test_stale_ineligible_or_read_only_body_cannot_publish(body, condition):
    session, _, _, publish = body
    generation = session.generation
    row = task("failed")
    if condition == "old_generation":
        generation -= 1
    elif condition == "old_activity":
        row["activityId"] = "old-game"
    elif condition == "read_only":
        session.autonomous = False
        session.permissions = {"game.observe"}
    else:
        setattr(session, condition, True)
    session.record_tasks([row], generation)
    publish.assert_not_called()
    assert not session.status()["decisionNeeded"]
    if condition.startswith("old_"):
        assert session.tasks == {}


def test_notification_is_not_a_claim_and_failure_preserves_pending_work(body):
    session, runtime, clock, publish = body
    publish.side_effect = BrokenPipeError()
    session.last_decision = clock.now
    session.record_tasks([task("cancelled", reason="requested")], 0)
    assert session.status()["decisionDelayMs"] == 2000
    assert session.claim_decision(0, "owner", "lease") is None
    clock.now += 1.5
    assert session.status()["decisionDelayMs"] == 500
    clock.now += .5
    for key in ("active", "presentation", "queue", "interrupt_hold"):
        setattr(runtime, key, True)
        assert session.claim_decision(0, "owner", "lease") is None
        setattr(runtime, key, False)
    assert session.claim_decision(0, "replacement", "lease") is None
    assert session.claim_decision(0, "owner", "lease")
    assert not session.decision_needed


def test_active_monitor_reads_events_only_and_stops_fast_checks_at_terminal(body, monkeypatch):
    session, runtime, clock, publish = body
    read_at, beat_at = [], []
    def host(method, params):
        if method=="minecraft.heartbeat":
            beat_at.append(clock.now)
            return {"controlRevision":0}
        assert method=="minecraft.events"
        read_at.append(clock.now)
        rows = [task("succeeded")] if clock.now >= 102.25 and params["after"] == 0 else []
        packet = {"events":[{"task":row} for row in rows], "cursor":int(clock.now >= 102.25)}
        return {"controlRevision":0,"events":packet}
    runtime.host.request.side_effect = host
    session.record_tasks([task("queued")], 0)
    def advance(delay):
        clock.now += delay
        if clock.now >= 106:
            session.monitor_stop.set()
    monkeypatch.setattr(session.monitor_changed, "wait", advance)
    session._monitor(0, session.monitor_stop)
    assert beat_at == [102,104]
    assert read_at == [100 + n*.25 for n in range(1,10)] + [104]
    publish.assert_called_once()
    assert session.tasks["private-task"]["state"]=="succeeded"


@pytest.mark.parametrize("mode", ["idle", "paused", "suspended", "legacy"])
def test_idle_and_legacy_monitor_only_wait_for_next_heartbeat(body, monkeypatch, mode):
    session, _, clock, _ = body
    if mode != "idle":
        session.record_tasks([task("running")], 0)
    if mode=="legacy":
        session.event_revisions=False
    if mode in {"paused","suspended"}:
        setattr(session,mode,True)
    checks = []
    def advance(delay):
        assert delay == 2
        clock.now += delay
        if clock.now >= 110:
            session.monitor_stop.set()
    monkeypatch.setattr(session.monitor_changed,"wait",advance)
    monkeypatch.setattr(session,"poll_tasks",lambda gen,events_only: checks.append((gen,events_only)))
    session._monitor(0,session.monitor_stop)
    assert checks==[(0,False)]*4


def test_repeated_model_guards_use_revisioned_events_without_renewing_lease(body):
    session, runtime, _, _ = body
    def request(method, params):
        if method=="minecraft.heartbeat":
            return {"controlRevision":0}
        assert method=="minecraft.events"
        return {"controlRevision":0, "events":{"events":[],"cursor":0}}
    runtime.host.request.side_effect=request
    session.poll_tasks(0)
    runtime.host.request.reset_mock()
    for _ in range(12):
        session.validate_decision(0,0,refresh=True)
    assert [c.args[0] for c in runtime.host.request.call_args_list] == ["minecraft.events"]*12


@pytest.mark.parametrize("changed", [1, None, False])
def test_changed_or_missing_native_revision_never_grants_control_on_a_fast_read(body, changed):
    session, runtime, _, publish = body
    session.event_revisions=True
    runtime.host.request.return_value={
        "controlRevision":changed, "events":{"events":[{"task":task("succeeded")}],"cursor":1}}
    with pytest.raises(game.MinecraftError, match="revoked"):
        session.validate_decision(0,0,refresh=True)
    assert session.control_pending and not session.suspended and session.decision_revision != 0
    assert runtime.host.request.call_args.args[0] == "minecraft.events"
    publish.assert_not_called()


def test_late_event_batch_does_not_wake_or_advance_replacement(body):
    session, runtime, _, publish = body
    def replace(method, args):
        session.activity_id="new-activity"
        session.cursor=71
        return {"controlRevision":0,"events":{"cursor":2,"events":[{"task":task("failed")}],
                                                "chat":{"externalCursor":3}}}
    runtime.host.request.side_effect=replace
    session.poll_tasks(0,events_only=True)
    assert not session.tasks and not session.decision_needed and session.cursor==71 and session.chat_cursor==0
    publish.assert_not_called()


def test_takeover_before_next_heartbeat_preserves_fresh_player_resume(body):
    session, runtime, _, publish = body
    runtime.host.request.side_effect=[
        {"controlRevision":1, "events":{"events":[{"task":task("cancelled", reason="manual_takeover")}],"cursor":1}},
        {"paused":False},
        {"accepted":True,"task":task("queued","new")},
        {"controlRevision":2,"controlPaused":False,"suspended":False},
        {"controlRevision":2,"events":{"events":[],"cursor":1}},
    ]
    session.poll_tasks(0,events_only=True)
    assert session.control_pending and session.paused and not session.suspended
    session.execute("resume",{},0,"owner","lease")
    submitted=session.execute("submit", {"taskId":"new","skill":"navigate","args":{"x":1,"y":64,"z":2}},
                              0,"owner","lease")
    assert submitted["accepted"] and session.autonomous
    assert session.claim_decision(0,"owner","lease") is None
    session.poll_tasks(0)
    assert not session.control_pending and session.body_revision==2
    assert session.claim_decision(0,"owner","lease")
    publish.assert_not_called()


def test_current_client_negotiates_after_resume_once_before_model_validation(body, monkeypatch):
    session, runtime, _, _ = body
    methods = []
    def request(method, params=None):
        methods.append(method)
        if method=="minecraft.capabilities":
            return {"taskProtocol":1,"decisionProtocol":1,"controlRevision":0}
        if method=="minecraft.resume":
            return {"controlRevision":0,"paused":False}
        if method=="minecraft.events":
            return {"controlRevision":1,"events":{"events":[],"cursor":0}}
        if method=="minecraft.heartbeat":
            return {"controlRevision":1,"controlPaused":False,"suspended":False}
        return {}
    runtime.host.request.side_effect=request
    monkeypatch.setattr(session,"_monitor",lambda *_:None)
    status=session.connect(1234,"x"*40,"world","player",["game.observe","game.modify"],"owner","lease")
    assert status["decisionNeeded"] and session.body_revision==1
    assert methods.count("minecraft.heartbeat")==1
    claim=session.claim_decision(session.generation,"owner","lease")
    for _ in range(6):
        session.validate_decision(session.generation,claim["decisionRevision"],refresh=True)
    assert methods.count("minecraft.heartbeat")==1 and methods.count("minecraft.events")==7
    assert "minecraft.observe" not in methods

@pytest.mark.parametrize("reason", ["scene_changed", "scene_or_life_changed", "identity_or_life_changed"])
def test_legacy_scene_notice_invalidates_decision_even_with_unchanged_revision(body, reason):
    session, runtime, _, _ = body
    session.body_revision = 0
    session.event_revisions = True
    session.decision_needed = True
    decision = session.claim_decision(0, "owner", "lease")
    revision = decision["decisionRevision"]
    session.pending_look = session._decision_scope()
    session.decision_sample = object()
    notice = dict(task("cancelled", "control-2", reason=reason), skill="control")
    runtime.host.request.side_effect = lambda *_: {
        "controlRevision":0, "events":{"events":[{"task":notice}], "cursor":2}}
    with pytest.raises(game.MinecraftError, match="revoked"):
        session.validate_decision(0, revision, refresh=True)
    assert session.pending_look is None and session.decision_sample is None
    assert session.decision_needed and session.autonomous and not session.paused
    first = session.decision_revision
    session.record_tasks([notice],0)
    assert session.decision_revision == first


@pytest.mark.parametrize("scenario", ["event","gap","snapshot","query","cancel"])
def test_late_terminal_is_saved_only_for_previously_dispatched_task(body, scenario):
    session, runtime, _, publish = body
    binding, activity = session.binding, session.activity_id
    for ident in ("original","unrelated","waiting","wrong","prior"):
        journal.prepare_dispatch(binding, activity, dict(taskId=ident,skill="navigate",args={}))
        session.record_tasks([task("queued",ident)],0)
    journal.record(binding,activity,[task("cancelled","prior",reason="requested")])
    terminal = task("succeeded","original")
    rows = [terminal,task("running","waiting"),task("failed","unrelated",activityId="other"),
            {**task("succeeded","wrong"),"skill":"lookAt"},task("succeeded","prior"),task("succeeded","alien")]
    def late(method,args):
        if scenario=="snapshot" and method=="minecraft.events":
            return {"controlRevision":0,"events":{"gap":True,"cursor":50,"events":[]}}
        session.stop(notify=False)
        session.activity_id="other"
        session.binding=dict(binding)
        session.cursor=42
        if method=="minecraft.events":
            return {"controlRevision":0,"events":{"gap":scenario=="gap","cursor":50,
                                                   "events":[{"task":row} for row in rows]}}
        if method=="minecraft.cancel":
            return {"task":terminal}
        assert method=="minecraft.task"
        return {"tasks":rows}
    runtime.host.request.side_effect=late
    if scenario in ("query","cancel"):
        with pytest.raises(game.MinecraftError,match="Late"):
            session.execute("task" if scenario=="query" else "cancel",{"taskId":"original"},0,"owner","lease")
    else:
        session.poll_tasks(0, events_only=True)
    assert runtime.host.request.call_count == (2 if scenario=="snapshot" else 1)
    saved = {row["taskId"]:row for row in journal.history(binding,activity=activity)}
    assert saved["original"]["state"]=="succeeded" and saved["original"]["evidence"]=={"arrived":True}
    assert saved["original"]["dispatch"]=="observed"
    assert all(saved[key]["state"]=="unknown" for key in ("waiting","unrelated","wrong"))
    assert saved["prior"]["state"]=="cancelled" and "alien" not in saved
    assert not journal.history(binding,activity="other")
    assert not session.tasks and not session.decision_needed and session.cursor==42
    publish.assert_not_called()


@pytest.mark.parametrize("stage", ["configure","capabilities","resume"])
def test_revocation_during_negotiation_never_restores_removed_authority(body, stage):
    session, runtime, _, publish = body
    methods=[]
    def request(method, args=None):
        methods.append(method)
        if method=="minecraft."+stage:
            session.stop(notify=False)
        return {"taskProtocol":1,"controlRevision":0,"skills":[],"decisionProtocol":1}
    runtime.host.request.side_effect=request
    with pytest.raises(game.MinecraftError,match="revoked"):
        session.connect(1234,"x"*40,"world","player",["game.observe","game.modify"],"owner","lease")
    assert not session.binding and not session.permissions and not session.capabilities
    assert not session.autonomous and not session.decision_needed
    assert methods[-1]=="minecraft."+stage
    publish.assert_not_called()
