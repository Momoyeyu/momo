"""Five-field comparison. Pi, editor command mapping and projection are real, input and model are synthetic."""
from collections import defaultdict
from math import ceil
import os
from statistics import median
from time import perf_counter_ns

import pytest

from test_local_computer_attention import _window_call, _window_turn, local, window  # noqa: F401


SAMPLES = max(1, int(os.environ.get("MOMO_CUA_FORM_SAMPLES", "1")))
POLICIES = ("changes", "overview")
SCENES = ("still", "corner")


def _schedule():
    # Pair each policy with the same synthetic form. Alternate the starting
    # policy and scene so process warm-up or drift never favours one path.
    for n in range(0 if SAMPLES > 1 else 1, SAMPLES + 1):
        for scene in SCENES if n % 4 < 2 else reversed(SCENES):
            for policy in POLICIES if n % 2 == 0 else reversed(POLICIES):
                yield n, scene, policy


@pytest.fixture(scope="module")
def timings():
    times = defaultdict(list)
    yield times
    if SAMPLES > 1:
        for (scene, policy), values in sorted(times.items()):
            p95 = sorted(values)[ceil(.95 * len(values)) - 1]
            print(f"{scene} {policy} n={len(values)} p50={median(values):.2f}ms p95={p95:.2f}ms")


@pytest.mark.parametrize("sample,scene,policy", list(_schedule()))
def test_five_fields_use_the_same_inputs_fewer_reads(window, monkeypatch, sample, scene, policy, timings):
    # The next field is always outside the changed corner. A changed crop is
    # usable for typing in the focused field, never for the next field's click.
    if scene == "corner":
        window.delta = {"x": 30, "y": 40, "width": 240, "height": 110}
    fields = [(260, 50 + i * 60, f"field{i + 1}") for i in range(5)]
    inputs, expected = [], []
    for x, y, text in fields:
        inputs.extend([dict(action="click", x=x, y=y), dict(action="type", text=text)])
        expected.extend([dict(action="click", x=2*x, y=2*y), dict(action="type", text=text)])
    versions = []

    def script(results):
        previous = results.get(str(len(results)))
        if previous and "executed" in previous:
            assert previous["executed"] and not previous["verified"]
        if not inputs:
            return
        ident = str(len(results) + 1)
        if not previous or inputs[0]["action"] == "click" and previous["view"] != "overview":
            return [_window_call(ident, view="overview")]
        step = inputs.pop(0)
        if step["action"] == "click":
            assert previous["pixelsFollow"] and not previous.get("sourceRect")
        versions.append(previous["version"])
        after = policy if step["action"] == "type" and inputs else "changes"
        return [_window_call(ident, "computer_action", version=versions[-1], after=after, **step)]

    start = perf_counter_ns()
    requests = _window_turn(monkeypatch, script)
    duration_ms = (perf_counter_ns() - start) / 1e6
    assert not inputs and len(set(versions)) == 10
    assert [c for c in window.calls if c["action"] != "observe"] == expected
    views = [c["view"] for c in window.calls if c["action"] == "observe"]
    extra = 4 if policy == "changes" else 0
    assert len(requests) == 12 + extra
    assert len(views) == 11 + extra and views.count("overview") == 5
    assert sum(len(images) for _, images in requests) == (5 if scene == "still" else len(views))
    if sample:
        timings[scene, policy].append(duration_ms)
