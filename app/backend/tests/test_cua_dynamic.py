"""Moving visual targets through the real Pi stdio loop and chat interrupt.

Build the Pi harness, then run from app/backend.
  python -m pytest -q -s tests/test_cua_dynamic.py
  MOMO_DYNAMIC_WALL=1 MOMO_DYNAMIC_SEEDS=5 python -m pytest -q -s tests/test_cua_dynamic.py -k wall

Only JPEGs and tool receipts reach the in-process pixel policy. A scripted
clock moves the target during waits, delivery and decisions, independently of
clicks. The optional wall cases run against monotonic time with no injected
model delays. Neither path runs a model, network server, OS input or screen
capture. The stale-tile check is a simulated host guard, not the macOS helper.
'blind' skips that check and 'repeat_control' deliberately repeats with a new
version. Both are negative controls. Only software_frame_to_hit_ms always
uses real elapsed time from starting image production to a successful click.
Wait durations and cue latencies use each case's stated clock.
"""
import asyncio
import io
import json
import math
import os
import random
from collections import defaultdict

import pytest
from PIL import Image

from app.api import chat
from app.core.plugin_host import HostError
from app.services import app_permissions, computer, coordinator, llm, pi_transport
from test_cua_form_benchmark import Form, OWNER, clock, read_screen, run
from test_local_computer_attention import local, _window_call  # noqa: F401

SEEDS = max(1, int(os.environ.get("MOMO_DYNAMIC_SEEDS", "1")))
WAIT = 120
TASK = "Watch the Test board. Click the red target once per appearance, wait for moves, and verify in green."


class MovingBoard(Form):
    def __init__(self, case, seed):
        super().__init__(seed, case if case in ("wait", "decision") else "")
        self.case = case
        self.wall = case.startswith("wall")
        self.path = random.Random(seed).sample(range(len(self.cells)), 3)
        self.first = 270 if case == "quiet" else 90
        self.period = int(case[4:]) if self.wall else 55 if case == "overrun" else 140
        self.think_ms = 0 if self.wall else 95 if case == "overrun" else 22
        self.now = 0
        self.previous = None
        self.hits = set()
        self.waits, self.responses, self.cue_lags = [], [], []
        self.wrong = self.duplicates = self.rejected = self.timeouts = self.late = 0
        self.read_ids = set()
        self.late_images = 0

    def tick(self):
        if self.wall:
            now = clock()
            return (now - self.timeline.setdefault("epoch", now)) / 1e6
        return self.now

    def marker(self, now):
        index = int((now - self.first) // self.period)
        if 0 <= index < len(self.path):
            return self.path[index], index in self.hits
        return -1, False

    def show(self, now):
        # Reuse the form's neutral fields, red cue and green confirmation.
        self.target, green = self.marker(now)
        self.saved = (self.target, self.code) if green else None

    def read(self, params):
        command = params["command"]
        self.read_ids.add(params["liveReadId"])
        view = command["view"]
        assert view in ("overview", "changes")
        if view == "changes":
            assert params["version"] == command["base"] == self.version
        if "waitMs" in command:
            assert view == "changes" and command["waitMs"] == WAIT
            self.wait_at("wait")
            start = self.tick()
            if self.marker(start) == self.previous:
                # Wait only to the first scheduled transition or the deadline.
                transitions = (self.first + i * self.period for i in range(len(self.path) + 1))
                end = min(start + WAIT, next((t for t in transitions if t > start), start + WAIT))
                if self.wall:
                    self.revoked.wait(max(0, end - self.tick()) / 1000)
                else:
                    self.now = end
            self.waits.append(self.tick() - start)
        at = self.tick()
        self.previous = self.marker(at)
        self.show(at)
        self.painted = clock()
        frame = self.observe(view)
        if "waitMs" in command and not frame["changed"]:
            self.timeouts += 1
        if self.case in ("late", "blind") and self.target >= 0 and not self.late:
            # A delayed frame arrives after the target moved. Its observation
            # version is still current. Its pixels no longer match.
            self.now += self.period + 25
            self.late += 1
        return frame

    def _dispatch(self, command):
        assert command["action"] == "click"
        x, y = command["x"], command["y"]
        self.show(self.tick())
        if self.case != "blind":
            # Foreground pixel proof approximated by one source tile. The
            # blind control measures wrong clicks with identical frame lag.
            edge = 128 // self.ratio
            left, top = int(x // edge) * edge, int(y // edge) * edge
            box = (left, top, left + edge, top + edge)
            with Image.open(io.BytesIO(self.last_frame)) as prior:
                if prior.crop(box).tobytes() != self.paint().crop(box).tobytes():
                    self.rejected += 1
                    raise HostError("STALE_OBSERVATION")
        now = self.tick()
        target, green = self.marker(now)
        clicked = next((i for i, (left, top) in enumerate(self.cells)
                        if left + 7 <= x / self.scale < left + 45 and top + 6 <= y / self.scale < top + 44), None)
        self.effects.append(("click", clock()))
        if clicked != target:
            self.wrong += 1
        elif green:
            self.duplicates += 1
        else:
            index = self.path.index(target)
            self.hits.add(index)
            self.cue_lags.append(now - self.first - index * self.period)
            self.responses.append((clock() - self.painted) / 1e6)
        return {"executed": True}


class Tracker:
    """No timer, target schedule, seed, expected answer or application state."""
    def __init__(self):
        self.confirmed = self.waits = self.stale = self.silent = 0

    def choose(self, receipt, images):
        if receipt.get("active") is False:
            return "Complete." if self.confirmed == 3 else "Incomplete."
        if receipt.get("code") == "STALE_OBSERVATION":
            self.stale += 1
            return "computer_observe", {"view": "overview"}
        decision = read_screen(receipt, images)
        if isinstance(decision, tuple):
            if decision[0] != "computer_release":
                return decision
            if receipt.get("executed") is True:
                self.confirmed += 1
        self.silent = self.silent + 1 if receipt.get("changed") is False else 0
        if self.confirmed == 3 or self.waits == 8 or self.silent >= 2:
            return "computer_release", {}
        self.waits += 1
        return "computer_observe", dict(view="changes", version=receipt["version"], waitMs=WAIT)


def exercise(board, local, monkeypatch):
    runtime, control, camera, _, calls = local
    runtime.owner.update(OWNER)
    control.stop()
    calls.clear()
    runtime.schema()
    for module in (chat, coordinator):
        monkeypatch.setattr(module, "runtime", runtime)
    for module in (app_permissions, computer):
        monkeypatch.setattr(module, "native_desktop", lambda: True)
    camera.set_presence("test-owner", "lease", "pet", 1, True)
    camera.set_presence("test-owner", "lease", "pet", 2, True, True, "balanced", 1)
    host = runtime.host.request

    def request(method, params=None):
        if method == "native.observe":
            return board.read(params)
        if method == "native.action":
            return board.apply(params["command"])
        if method == "native.stop":
            board.stop()
        result = host(method, params)
        if method == "native.start":
            assert params.get("liveWindow") is True
            result.update(observationProtocol=1, liveWindowProtocol=1, changeWaitProtocol=1)
        return result

    tracker = Tracker()
    replay = None

    def provider(_cfg, messages, *, tools, **kwargs):
        nonlocal replay
        previous = [json.loads(row["content"]) for row in messages if row["role"] == "tool"]
        images = [p["image_url"]["url"] for row in messages if isinstance(row.get("content"), list)
                  for p in row["content"] if p.get("type") == "image_url"]
        receipt = previous[-1] if previous else {}
        if images and board.revoked.is_set():
            board.late_images += 1
        assert bool(images) == bool(receipt.get("pixelsFollow"))
        decision = tracker.choose(receipt, images)
        if isinstance(decision, str):
            yield {"type": "text", "delta": decision}
            return
        if previous:
            board.now += board.think_ms
        if decision[0] == "computer_action":
            board.wait_at("decision")
            if board.case in ("replay", "repeat_control") and replay is None:
                replay = decision
        elif replay and tracker.confirmed == 1:
            # Same coordinates. Only the negative control deliberately
            # requests a second click on the newly published green version.
            if board.case == "repeat_control":
                replay = replay[0], dict(replay[1], version=receipt["version"])
            decision, replay = replay, False
        name, args = decision
        assert name in {tool["function"]["name"] for tool in tools}
        yield {"type": "tool_calls", "calls": [_window_call(f"dynamic-{len(previous)}", name, **args)]}

    monkeypatch.setattr(runtime.host, "request", request)
    monkeypatch.setattr(llm, "chat_stream", provider)
    assert pi_transport.callback_model()
    events = asyncio.run(run(board, text=TASK))
    assert not [e for e in events if e["t"] == "error"], events
    assert control.target is None and calls.count("native.stop") == 1
    assert len(board.read_ids) == 1 and all(board.read_ids)
    assert not board.after_stop and not board.held and not board.late_images
    return tracker, [e["text"] for e in events if e["t"] == "sentence"]


def distribution(values):
    if not values:
        return None
    values = sorted(values)
    return {"n": len(values), **{
        f"p{p}": round(values[math.ceil(len(values) * p / 100) - 1], 2) for p in (50, 95)
    }}


@pytest.fixture(scope="module")
def report():
    batches = defaultdict(list)
    yield batches
    summary = {}
    for case, trials in batches.items():
        board = trials[0][0]
        hits = sum(len(b.hits) for b, _ in trials)
        count = len(trials)
        waits = [ms for b, _ in trials for ms in b.waits]
        complete = sum(len(b.hits) == t.confirmed == 3 for b, t in trials)
        summary[case] = {
            "runs": count, "clock": "monotonic" if board.wall else "script",
            "negative_control": case in ("blind", "repeat_control"),
            "scripted_decision_ms": board.think_ms,
            "first_cue_ms": board.first, "period_ms": board.period, "tile_guard": case != "blind",
            "wait_budget_ms": WAIT, "injected_delays": sum(b.late for b, _ in trials),
            "correct_clicks": hits, "missed": 0 if board.pause else count * 3 - hits,
            "wrong": sum(b.wrong for b, _ in trials), "repeated": sum(b.duplicates for b, _ in trials),
            "confirmed": sum(t.confirmed for _, t in trials),
            "completed": complete, "unfinished": count - complete, "interrupted": count if board.pause else 0,
            "clean": sum(len(b.hits) == t.confirmed == 3 and not (b.duplicates or b.wrong) for b, t in trials),
            "late_commands": sum(len(b.after_stop) for b, _ in trials),
            "late_images": sum(b.late_images for b, _ in trials),
            "tile_rejections": sum(b.rejected for b, _ in trials),
            "version_rejections": sum(t.stale - b.rejected for b, t in trials),
            "timeouts": sum(b.timeouts for b, _ in trials),
            "wait_ms": distribution(waits), "total_wait_ms": round(sum(waits), 2),
            "stop_to_quiet_ms": distribution([(b.timeline["quiet"] - b.timeline["interrupt"]) / 1e6
                                              for b, _ in trials if b.pause]),
            "cue_to_hit_ms": distribution([ms for b, _ in trials for ms in b.cue_lags]),
            "software_frame_to_hit_ms": distribution([ms for b, _ in trials for ms in b.responses]),
        }
    print("\n" + json.dumps({"pi_dynamic": summary}))


CASES = ["follow", "quiet", "late", "blind", "replay", "repeat_control", "overrun", "wait", "decision"]
if os.environ.get("MOMO_DYNAMIC_WALL") == "1":
    CASES += ["wall60", "wall120", "wall240"]


@pytest.mark.parametrize("case", CASES)
@pytest.mark.parametrize("seed", range(SEEDS))
def test_moving_target(local, monkeypatch, case, seed, report):
    board = MovingBoard(case, seed + 17)
    tracker, reply = exercise(board, local, monkeypatch)
    count = len(board.hits)
    report[case].append((board, tracker))
    assert count <= 3 and tracker.confirmed <= count
    if board.pause:
        assert not reply and not board.effects and board.timeline["interrupt"] <= board.timeline["host"]
    else:
        assert reply == (["Complete."] if tracker.confirmed == 3 else ["Incomplete."])
    assert len(board.effects) == count + board.wrong + board.duplicates
    if board.wall:
        return  # performance is observed, not a CI threshold
    assert board.duplicates == int(case == "repeat_control") and board.wrong == int(case == "blind")
    assert count == {"wait": 0, "decision": 0, "late": 2, "blind": 2, "overrun": 0}.get(case, 3)
    assert board.rejected == int(case in ("late", "overrun"))
    assert board.late == int(case in ("late", "blind"))
    assert tracker.stale == board.rejected + int(case == "replay")
    assert board.waits and all(0 <= elapsed <= WAIT for elapsed in board.waits)
    if case == "follow":
        assert board.waits == [68, 96, 96] and tracker.confirmed == 3
    if case == "quiet":
        assert board.timeouts == 1 and board.waits == [120, 106, 96, 96]
