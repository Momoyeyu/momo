"""The compact Pi transport is a lossless projection of the existing preflight."""

from copy import deepcopy

import pytest

from app.core.model_error import LlmError
from app.services.pi_transport import DialogueWire


def startup():
    return {
        "messages": [{"role": "system", "content": "scope"}, {"role": "user", "content": "hello"}],
        "tools": [{"function": {"name": "read", "parameters": {"type": "object"}}}],
        "bindings": {"read": "momo.qq"},
        "readOnlyTools": ["read"],
        "config": {"key": "private", "model": "local"},
    }


INITIAL = {"dialogueWire": 2, "round": 0, "initialMessages": True}


def test_dialogue_preflight_is_still_required_before_reusing_any_startup_field():
    original = startup()
    wire = DialogueWire(original)
    prepared = []

    def preflight(params):
        prepared.append(params["messages"])
        return {**original, "callbackModel": False}

    assert wire.prepare(INITIAL, preflight) == {
        "initialMessages": True,
        "initialCatalog": True,
        "callbackModel": False,
    }
    assert prepared == [original["messages"]]
    with pytest.raises(LlmError, match="reference"):
        wire.prepare(INITIAL, preflight)
    assert prepared == [original["messages"]]


@pytest.mark.parametrize("control", [{"compactBy": 300}, {"stop": True}])
def test_stop_and_budget_control_round_trips_take_priority(control):
    wire = DialogueWire(startup())
    assert wire.prepare(INITIAL, lambda _: control) == control


def test_clock_projection_and_credential_changes_do_not_mutate_startup_or_cross_runs():
    current = startup()
    wire = DialogueWire(current)
    current["messages"][0]["content"] = "new information"
    current["config"]["key"] = "different"
    other = DialogueWire(current)
    current["messages"].insert(1, {"role": "system", "content": "clock"})
    packet = wire.prepare(INITIAL, lambda _: current)
    assert packet["messages"] == current["messages"] and packet["config"] == current["config"]
    assert wire.start["messages"] == startup()["messages"]
    assert wire.start["config"] == startup()["config"]
    assert other.start["messages"][0]["content"] == "new information"
    assert len(other.start["messages"]) == 2


@pytest.mark.parametrize("changed", ["schema", "withdraw", "binding", "scheduling"])
def test_any_tool_or_grant_change_resends_the_complete_new_catalog(changed):
    current = startup()
    wire = DialogueWire(current)
    if changed == "schema":
        current["tools"][0]["function"]["parameters"]["type"] = "string"
    elif changed == "withdraw":
        current["tools"].clear()
    elif changed == "binding":
        current["bindings"]["read"] = "replacement"
    else:
        current["readOnlyTools"].clear()
    packet = wire.prepare(INITIAL, lambda _: current)
    assert "initialCatalog" not in packet
    for field in ("tools", "bindings", "readOnlyTools"):
        assert packet[field] == current[field]
        assert wire.start[field] == startup()[field]


def test_old_peers_get_full_rows_and_media_never_uses_initial_text_references():
    current = startup()
    current["messages"][1]["content"] = [{"type": "image_url", "image_url": {"url": "momo-image:id"}}]
    wire = DialogueWire(current)
    assert not wire.start["plainTextStart"]
    assert wire.prepare({"messages": []}, lambda _: current) == current
    with pytest.raises(LlmError, match="reference"):
        DialogueWire(current).prepare(INITIAL, lambda _: current)

    projection = deepcopy(current)
    projection["messages"][1]["content"][0]["image_url"]["url"] = "data:image/png;base64,Zg=="
    packet = wire.prepare({"dialogueWire": 2, "messages": current["messages"]}, lambda _: projection)
    assert packet["messages"] == projection["messages"]
    assert "data:image" not in str(wire.start)


@pytest.mark.parametrize("bad", [{"folded": True}, {"round": 1}, {"messages": []}])
def test_stale_or_ambiguous_projection_references_never_reach_a_provider(bad):
    with pytest.raises(LlmError, match="reference"):
        DialogueWire(startup()).prepare(
            {**INITIAL, **bad}, lambda _: pytest.fail("invalid request reached preflight")
        )
