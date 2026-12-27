"""Offline screen-to-effect and handoff probe.

From app/backend with the Pi harness built:
  MOMO_CUA_FORM_SAMPLES=10 python -m pytest -q -s tests/test_cua_form_benchmark.py

Pi, its loopback HTTP transport, chat, observation projection, coordinate
mapping and cancellation are real. A pixel reader replaces the model and a
form replaces the native host. No OS events, speech recognition, third-party
services or media. Times are local monotonic intervals. 'visible' starts at
the painted cue before PNG encoding, 'seen' at the provider before decoding,
'correct' when the intended field contains the entire value, 'commit' at the
virtual save and 'verified' at visual confirmation. Stop starts at the chat
interrupt API. 'quiet' requires the in-flight action and any keyup to finish.
"""
import asyncio
import base64
import io
import json
import math
import os
import random
import threading
from collections import defaultdict
from time import perf_counter_ns as clock

import pytest
from PIL import Image

from app.api import chat
from test_local_computer_attention import local  # noqa: F401
from test_pi_window_delivery import OWNER, pi_window  # noqa: F401

SAMPLES = max(1, int(os.environ.get("MOMO_CUA_FORM_SAMPLES", "1")))
ERROR_COUNTS = ("late_effects", "late_commands", "held_keys")


def read_screen(receipt, images):
    """Stateless agent. Its only inputs are the delivered tool receipt and JPEG."""
    if not receipt:
        assert not images
        return "computer_request", dict(application="Test", permissions=["observe", "interact"], view="overview")
    if not images:
        return "Unverified."
    url, = images
    header, data = url.split(",", 1)
    assert header == "data:image/jpeg;base64"
    with Image.open(io.BytesIO(base64.b64decode(data, validate=True))) as photo:
        assert photo.size == (receipt["imageWidth"], receipt["imageHeight"])
        width, height = photo.size
        rgb = photo.convert("RGB").load()
        # Neutral fields are grey. Only the selected one carries a coloured flag.
        hits = [(x, y) for y in range(height // 4, height, 5) for x in range(0, width, 5)
                if max(rgb[x, y]) - min(rgb[x, y]) > 115]
        if not hits:
            return "Unverified."
        x, y = [round(sum(axis) / len(axis)) for axis in zip(*hits)]
        r, g, b = rgb[x, y]
        action = dict(version=receipt["version"], after="changes")
        if r > 180 and g < 90:
            return "computer_action", dict(action, action="click", x=x, y=y)
        if r > 180 and g > 105:
            # Read the visible binary strip, including leading zeroes.
            bits = "".join("1" if rgb[round(width * (26 + col * 20) / 512), height // 8][0] > 128 else "0"
                           for col in range(24))
            return "computer_action", dict(action, action="type", text=bits)
        if b > 175 and r < 100:
            return "computer_action", dict(action, action="key", key="enter")
        if g > 135 and r < 100:
            return "computer_release", {}
        return "Unverified."


class Form:
    """An independent app in logical pixels. A dispatch receipt never mutates its state."""
    def __init__(self, seed, pause):
        rng = random.Random(seed)
        self.scale = (1, 1.5, 2)[seed % 3]
        self.ratio = 1 + seed % 2
        self.cells = [(x + rng.randrange(24), y + rng.randrange(8)) for x in (30, 280) for y in (88, 164, 240)]
        self.target = rng.randrange(len(self.cells))
        self.code = f"{rng.getrandbits(24):024b}"
        self.focus, self.values, self.saved = None, [""] * len(self.cells), None
        self.pause = pause
        self.blocked, self.proceed = threading.Event(), threading.Event()
        self.revoked, self.drained = threading.Event(), threading.Event()
        self.drained.set()
        self.held, self.timeline, self.effects = set(), {}, []
        self.last_frame, self.after_stop = None, []
        self.version = 0

    def wait_at(self, boundary):
        if self.pause == boundary or (self.pause == "unrelated" and boundary == "held"):
            self.blocked.set()
            assert self.proceed.wait(20), boundary  # deadlock guard, not a simulated delay

    def paint(self):
        w, h = int(512 * self.scale), int(320 * self.scale)
        image = Image.new("RGB", (w, h), "#343434")

        def draw(x, y, width, height, color):
            image.paste(color, tuple(round(u * self.scale) for u in (x, y, x + width, y + height)))

        for index, (x, y) in enumerate(self.cells):
            draw(x, y, 156, 50, "#737373")
            for k, bit in enumerate(self.values[index]):
                draw(x + 50 + 4 * k, y + 16, 3, 18, "white" if bit == "1" else "black")
            if index == self.target:
                flag = "#e53532"
                if self.focus == index:
                    flag = "#efab29" if not self.values[index] else "#737373"
                    if self.values[index] == self.code:
                        flag = "#225ae6"
                    for col, bit in enumerate(self.code):
                        draw(18 + col * 20, 26, 16, 28, "white" if bit == "1" else "black")
                if self.saved == (self.target, self.code):
                    flag = "#20b749"
                draw(x + 7, y + 6, 38, 38, flag)
        return image

    def observe(self, view):
        self.version += 1
        image = self.paint()
        w, h = image.size
        self.timeline.setdefault("visible", clock())
        payload = io.BytesIO()
        image.save(payload, "PNG")
        pixels = payload.getvalue()
        changed, self.last_frame = pixels != self.last_frame, pixels
        return dict(view=view, version=self.version, bounds=dict(x=-136, y=42, width=w, height=h),
                    sourceWidth=w * self.ratio, sourceHeight=h * self.ratio,
                    **({"data": base64.b64encode(pixels).decode()} if changed or view != "changes" else {}),
                    **({"changed": changed} if view == "changes" else {}))

    def apply(self, command):
        if self.revoked.is_set():
            self.after_stop.append(command["action"])
            return {"executed": False}
        self.drained.clear()
        try:
            return self._dispatch(command)
        finally:
            self.drained.set()

    def _dispatch(self, command):
        def effect(kind):
            stamp = clock()
            self.timeline.setdefault(kind, stamp)
            self.effects.append((kind, stamp))

        if command["action"] == "click":
            x, y = command["x"] / self.scale, command["y"] / self.scale
            self.focus = next((i for i, (left, top) in enumerate(self.cells)
                               if left <= x < left + 156 and top <= y < top + 50), None)
            effect("click")
        elif command["action"] == "type":
            if self.focus is not None:
                text = command["text"]
                for start in range(0, len(text), 16):
                    if self.revoked.is_set():
                        break
                    self.values[self.focus] += text[start:start+16]
                    effect("edit")
                    if self.focus == self.target and self.values[self.focus] == self.code:
                        self.timeline["correct"] = self.effects[-1][1]
                    self.wait_at("partial")
        else:
            assert (command["action"], command["key"]) == ("key", "enter")
            self.held.add("enter")
            effect("down")
            try:
                self.wait_at("held")
                if self.focus is not None and not self.revoked.is_set():
                    self.saved = (self.focus, self.values[self.focus])
                    effect("commit")
            finally:
                self.held.remove("enter")
                self.timeline["up"] = clock()
            self.wait_at("committed")
        return {"executed": True}

    def stop(self):
        self.timeline["host"] = clock()
        self.revoked.set()
        self.proceed.set()
        assert self.drained.wait(10), "pending action was not drained"
        assert not self.held
        self.timeline["quiet"] = clock()


@pytest.fixture(scope="module")
def results():
    batches = defaultdict(list)
    yield batches

    def stats(rows, key):
        values = sorted(row[key] for row in rows)
        return {f"p{p}": round(values[math.ceil(len(values) * p / 100) - 1], 3) for p in (50, 95)}

    if batches:
        print("\n" + json.dumps({"pi_form": {
            case: {"passed": len(rows), "requested": SAMPLES,
                   "ms": {k: stats(rows, k) for k in rows[0] if k not in ERROR_COUNTS},
                   "errors": {k: sum(row[k] for row in rows) for k in ERROR_COUNTS}}
            for case, rows in batches.items()
        }}))


async def run(form, text="Read the Test form, click the red field, copy the binary strip, press Enter and verify."):
    message = dict(**OWNER, messageId="form")
    form.timeline["request"] = clock()
    response = chat.chat(chat.ChatIn(**message, text=text))

    async def drain():
        return [json.loads(chunk.removeprefix("data: ")) async for chunk in response.body_iterator]

    def interrupt():
        req = chat.InterruptIn(**message, user=text)
        form.timeline["interrupt"] = clock()
        assert chat.interrupt(req).status_code == 204
        form.timeline["ack"] = clock()

    stream = asyncio.create_task(drain())
    try:
        if form.pause:
            assert await asyncio.to_thread(form.blocked.wait, 12), form.timeline
            if form.pause == "unrelated":
                wrong = chat.InterruptIn(**OWNER, messageId="other", user=text)
                assert (await asyncio.to_thread(chat.interrupt, wrong)).status_code == 204
                assert not form.revoked.is_set() and form.held == {"enter"}
                form.proceed.set()
            else:
                await asyncio.to_thread(interrupt)
        return await asyncio.wait_for(stream, 12)
    finally:
        form.proceed.set()
        if not stream.done():
            await asyncio.wait_for(stream, 12)


def exercise(form, runtime, pi_window, monkeypatch, fault=None):
    original = runtime.host.request
    verified = False

    def request(method, params=None):
        if method == "native.observe":
            return form.observe(params["command"]["view"])
        if method == "native.action":
            return form.apply(params["command"])
        if method == "native.stop":
            form.stop()
        return original(method, params)

    def decide(receipt, images):
        nonlocal verified
        if verified:
            assert receipt.get("active") is False and not images
            return "Saved."
        if images:
            form.timeline.setdefault("seen", clock())
        decision = read_screen(receipt, images)
        if isinstance(decision, tuple):
            name, fields = decision
            if name == "computer_release":
                verified = True
                form.timeline["verified"] = clock()
            if fields.get("action") == "click":
                form.wait_at("provider")
                if fault == "miss":
                    fields.update(x=1, y=1)
            if fields.get("action") == "type":
                if fault == "stale":
                    fields["version"] -= 1
                if fault == "wrong":
                    fields["text"] = fields["text"].translate(str.maketrans("01", "10"))
        return decision

    monkeypatch.setattr(runtime.host, "request", request)
    pi_window.decide_visual = decide
    events = asyncio.run(run(form))
    assert not pi_window.errors and not pi_window.summaries
    return [event["text"] for event in events if event["t"] == "sentence"]


@pytest.mark.parametrize("pause", ["", "provider", "partial", "held", "committed"])
@pytest.mark.parametrize("seed", range(SAMPLES))
def test_form_round_trip(pi_window, local, monkeypatch, pause, seed, results):
    form = Form(seed + 17, pause)
    reply = exercise(form, local[0], pi_window, monkeypatch)
    t = form.timeline
    assert form.revoked.is_set() and pi_window.control.target is None
    assert pi_window.stopped() == 1
    assert all(not value for i, value in enumerate(form.values) if i != form.target)
    failures = dict(held_keys=len(form.held), late_commands=len(form.after_stop),
                    late_effects=sum(at >= t.get("interrupt", t["host"]) for _, at in form.effects))
    assert not any(failures.values()), failures
    if pause:
        assert t["interrupt"] <= t["host"] <= t["quiet"] <= t["ack"]
        assert not reply
        assert len(form.effects) == {"provider": 0, "partial": 2, "held": 4, "committed": 5}[pause]
        assert form.saved == ((form.target, form.code) if pause == "committed" else None)
        expected = {"provider": "", "partial": form.code[:16], "held": form.code, "committed": form.code}
        assert form.values[form.target] == expected[pause]
        times = {f"stop_to_{key}": (t[key] - t["interrupt"]) / 1e6 for key in ("host", "quiet", "ack")}
        if pause == "held":
            assert t["down"] < t["interrupt"] <= t["up"] <= t["quiet"]
            times["stop_to_keyup"] = (t["up"] - t["interrupt"]) / 1e6
    else:
        assert reply == ["Saved."]
        assert [kind for kind, _ in form.effects] == ["click", "edit", "edit", "down", "commit"]
        assert form.saved == (form.target, form.code)
        assert t["visible"] <= t["seen"] <= t["click"] <= t["correct"] <= t["commit"] <= t["up"] <= t["verified"]
        times = {f"visible_to_{key}": (t[key] - t["visible"]) / 1e6
                 for key in ("seen", "click", "correct", "commit", "verified")}
        times["seen_to_click"] = (t["click"] - t["seen"]) / 1e6
        times["request_to_click"] = (t["click"] - t["request"]) / 1e6
    results[pause or "complete"].append({**times, **failures})


@pytest.mark.parametrize("fault", ["miss", "stale", "wrong", "unrelated"])
def test_only_the_requested_edit_and_matching_interrupt_count(pi_window, local, monkeypatch, fault):
    form = Form(22, "unrelated" if fault == "unrelated" else "")
    try:
        reply = exercise(form, local[0], pi_window, monkeypatch, fault)
        if fault == "unrelated":
            assert reply == ["Saved."] and form.saved == (form.target, form.code)
        else:
            assert reply == ["Unverified."] and form.saved is None and "verified" not in form.timeline
            assert ("edit" in form.timeline) == (fault == "wrong")
    finally:
        if pi_window.control.target is not None:
            pi_window.control.stop()
