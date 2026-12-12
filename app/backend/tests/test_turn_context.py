"""The model sees the actual current channel, independently of memory ownership."""

import copy
import json

import pytest

from app.services import compress
from app.services import llm
from app.services import checkpoint, prompt, turn


def capture(monkeypatch, *, source="qq", audience="owner", **kwargs):
    seen = []

    def provider(_config, messages, tools=None, **_kwargs):
        seen.append((copy.deepcopy(messages), copy.deepcopy(tools)))
        yield {"type": "text", "delta": "测试回复。"}

    monkeypatch.setattr(llm, "chat_stream", provider)
    events = list(turn.run_turn("你知道现在通过什么聊天吗？", source=source, audience=audience, **kwargs))
    assert not [event for event in events if event["t"] == "error"]
    return seen[0]


def contribution(source="qq"):
    return {"pluginId": "momo-" + source, "source": source, "scope": "current_turn",
            "sections": [{"id": source + "-private-chat", "content": "Your reply is automatically delivered to this same private conversation."}]}


def test_linked_owner_qq_turn_identifies_actual_channel(monkeypatch):
    messages, tools = capture(monkeypatch)
    systems = "\n".join(m["content"] for m in messages if m["role"] == "system")
    assert "Current reply channel: QQ" in systems
    assert "use attention_control" not in systems
    assert "attention_control" not in {item["function"]["name"] for item in tools}
    assert prompt.load_soul() in messages[0]["content"]
    assert "Chat opened at" not in systems


def test_current_plugin_context_reaches_provider_without_replaying_history(monkeypatch):
    gen = checkpoint.generation()
    checkpoint.begin_turn("old message", gen, "past", source="qq")
    checkpoint.append_sentence("I was using another app.", gen, "past")
    checkpoint.acknowledge(checkpoint.current_run(gen, "past"), "I was using another app.", gen)
    messages, _ = capture(monkeypatch, plugin_context=contribution())
    assert messages[-1]["role"] == "user"
    assert "Current reply channel: QQ" in messages[-2]["content"]
    assert "automatically delivered" in messages[-2]["content"]
    assert all(m["role"] != "assistant" for m in messages)
    assert "I was using another app." not in str(messages)


@pytest.mark.parametrize("source", ["wechat", "unrecognized"])
def test_retired_source_cannot_create_current_turn_or_plugin_context(monkeypatch, source):
    from app.core import db
    from app.services.turn_context import validate_plugin_context
    called = []
    monkeypatch.setattr(llm, "chat_stream", lambda *a, **k: called.append(True))
    with pytest.raises(ValueError, match="Unsupported"):
        list(turn.run_turn("old queued input", source=source, plugin_context=contribution(source)))
    with pytest.raises(ValueError):
        validate_plugin_context(contribution(source), source)
    assert called == []
    assert db.query("SELECT * FROM messages") == []


def test_local_turn_does_not_inherit_previous_channel_or_lose_controls(monkeypatch):
    capture(monkeypatch, plugin_context=contribution())
    messages, tools = capture(monkeypatch, source="meeting")
    assert "Current reply channel: chat" in messages[-2]["content"]
    assert "momo-qq" not in "\n".join(m["content"] for m in messages if m["role"] == "system")
    assert "attention_control" in {item["function"]["name"] for item in tools}


def test_remote_channel_never_enables_live_performance_even_for_owner(monkeypatch):
    presentation = {"expressions": [{"name": "happy", "desc": "smile"}], "motions": [],
                    "expressionState": {"name": None, "intensity": 0}}
    messages, _ = capture(monkeypatch, presentation=presentation)
    text = "\n".join(m["content"] for m in messages if m["role"] == "system")
    assert "Performance direction" not in text
    assert "Live performance mode" not in text


def test_remote_nonowner_retains_memory_isolation_and_channel(monkeypatch):
    messages, _ = capture(monkeypatch, audience="social:separate")
    text = "\n".join(m["content"] for m in messages if m["role"] == "system")
    assert "Current reply channel: QQ" in text
    assert "separate contact" in text


@pytest.mark.parametrize("bad", [
    {**contribution(), "source": "wechat"},
    {**contribution(), "pluginId": "other-plugin"},
    {**contribution(), "scope": "permanent"},
    {**contribution(), "token": "must-never-enter-model"},
    {**contribution(), "sections": [{"id": "channel", "content": "x" * 4001}]},
])
def test_mismatched_or_unbounded_plugin_context_is_rejected_before_model(monkeypatch, bad):
    called = []
    monkeypatch.setattr(llm, "chat_stream", lambda *a, **k: called.append(True))
    with pytest.raises(ValueError):
        list(turn.run_turn("hello", source="qq", plugin_context=bad))
    assert not called


def test_activation_clock_reaches_only_one_model_request(monkeypatch):
    from fastapi.testclient import TestClient

    from app import main
    from app.api import chat, meeting, onboarding
    from app.core import db, state, time as clock
    from app.services import coordinator, intro

    core = coordinator.Coordinator()
    for module in (main, chat, meeting, onboarding, coordinator):
        monkeypatch.setattr(module, "runtime", core)
    cfg = state.load()
    cfg["settings"]["llm"] = {"url": "https://example.test", "model": "test", "key": ""}
    state.write_state(cfg)
    with db.tx() as connection:
        intro._save(connection, {"version": 1, "phase": "completed", "legacy": True, "languageConfirmed": True})

    local_time = "2026-11-05 17:30:00"
    clock_reads = []
    requests = []

    def now():
        clock_reads.append(local_time)
        return {"local_24h": local_time, "tz": "UTC+08:00"}

    def provider(_config, messages, tools=None, **_kwargs):
        requests.append(copy.deepcopy(messages))
        user = next((row["content"] for row in reversed(messages) if row["role"] == "user"), None)
        if user in {"Initial time?", "Current time?"} and not any(row["role"] == "tool" for row in messages):
            assert "common_time" in {item["function"]["name"] for item in tools}
            yield {"type": "tool_calls", "calls": [{"id": "get-time", "type": "function",
                   "function": {"name": "common_time", "arguments": "{}"}}]}
            return
        yield {"type": "text", "delta": "Hello."}

    monkeypatch.setattr(clock, "now_info", now)
    monkeypatch.setattr("app.services.capability.now_info", now)
    monkeypatch.setattr(llm, "chat_stream", provider)
    with TestClient(main.app) as client:
        owner = {"clientId": "clock-test"}

        def enter(**options):
            response = client.post("/api/meeting/enter", json={**owner, **options})
            assert response.status_code == 200
            assert "pendingClock" not in response.json()
            owner["leaseId"] = response.json()["leaseId"]

        def send(text):
            response = client.post("/api/chat", json={**owner, "text": text})
            assert response.status_code == 200
            events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
            assert not [event for event in events if event["t"] == "error"]
            done = next(event for event in events if event["t"] == "done")
            assert client.post("/api/meeting/presentation", json={
                **owner, "runId": done["runId"], "generation": done["generation"], "token": done["presentationToken"],
                "outcome": "completed", "text": "".join(event["text"] for event in events if event["t"] == "sentence"),
            }).status_code == 200

        enter()
        local_time = "2026-11-05 17:31:00"
        assert client.post("/api/meeting/heartbeat", json=owner).status_code == 200
        enter(restore=True)
        with core.run("auto-reaction", client=owner["clientId"], lease=owner["leaseId"]):
            observation = {"source": "test desktop", "observedAt": local_time}
            events = list(turn.run_turn("", run_id="auto-reaction", observation=observation))
        assert not [event for event in events if event["t"] == "error"]
        oversized = client.post("/api/chat", json={**owner, "text": "x" * 60_000})
        assert "exceeds the configured context budget" in oversized.text
        send("Initial time?")
        send("Let's talk.")
        enter(restore=True)
        local_time = "2026-11-05 17:32:00"
        send("Current time?")
        assert client.post("/api/meeting/leave", json=owner).status_code == 200
        del owner["leaseId"]
        local_time = "2026-11-05 17:40:00"
        enter()
        send("I'm back.")

    anchors = [[row["content"] for row in messages if row["role"] == "system"
                and row["content"].startswith("Chat opened at")] for messages in requests]
    assert [len(items) for items in anchors] == [0, 1, 0, 0, 0, 0, 1]
    assert "17:30:00" in anchors[1][0]
    assert "17:40:00" in anchors[6][0]
    assert clock_reads == ["2026-11-05 17:30:00", "2026-11-05 17:31:00",
                           "2026-11-05 17:32:00", "2026-11-05 17:40:00"]
    for index, hour in ((2, "17:31:00"), (5, "17:32:00")):
        result = next(row for row in requests[index] if row["role"] == "tool")
        assert result["tool_call_id"] == "get-time"
        assert json.loads(result["content"])["local_24h"].endswith(hour)
    assert not db.query("SELECT body FROM pi_harness_entries WHERE body LIKE '%Chat opened at%'")

def test_provider_usage_bounds_unchanged_prefix_and_byte_counts_only_new_suffix():
    from app.services.prompt_projection import ContextMessages
    from app.services.context_policy import estimate_request, estimate
    prefix = [{'role':'system','content':'中文上下文'*4000}]
    tools = [{'type':'function','function':{'name':'observe','description':'pixels'}}]
    messages = ContextMessages(prefix)
    messages.usage_anchor = ([dict(row) for row in prefix], tools, 5000)
    messages.append({'role':'tool','content':'Small result','tool_call_id':'one'})
    assert estimate_request(messages, tools) == 5000 + estimate(messages[1:])
    assert estimate_request(messages, tools) < estimate(messages, tools)
    # Disabling tools for the final acknowledgement only removes prompt content;
    # the measured larger prompt remains a conservative bound.
    assert estimate_request(messages, []) == 5000 + estimate(messages[1:])
    added_tools = [*tools, {'type':'function','function':{'name':'new','parameters':{}}}]
    assert estimate_request(messages, added_tools) == estimate(messages, added_tools)
    messages[0] = {'role':'system','content':'Changed prefix'}
    assert estimate_request(messages, tools) == estimate(messages, tools)


def test_owned_refresh_charges_new_prefix_and_unmeasured_effects_without_forgetting_usage():
    from app.services.prompt_projection import ContextMessages
    from app.services.context_policy import estimate_request, estimate
    common={'role':'system','content':'unchanged instructions '*2500}
    old=[common,{'role':'user','content':'old dialogue'},{'role':'assistant','content':'old answer'}]
    tools=[{'type':'function','function':{'name':'minecraft_action'}}]
    messages=ContextMessages(copy.deepcopy(old));messages.base_count=len(old)
    messages.usage_anchor=(copy.deepcopy(old),copy.deepcopy(tools),5000)
    effect=[{'role':'assistant','tool_calls':[{'id':'effect','function':{'name':'minecraft_action','arguments':'{"action":"submit"}'}}]},
            {'role':'tool','tool_call_id':'effect','content':'Verified actual action receipt; keep this unchanged'}]
    messages.extend(copy.deepcopy(effect))
    summary={'role':'system','content':'New summary replaces the dialogue; fresh trusted facts.'}
    messages.rebuild=lambda:[copy.deepcopy(common),copy.deepcopy(summary)]
    messages.refresh()
    assert messages[-2:]==effect
    assert messages.usage_anchor[0]==messages
    assert messages.usage_anchor[2]==5000+estimate([summary,*effect])
    expected=messages.usage_anchor[2]+estimate([])  # Request framing remains conservatively charged.
    assert estimate_request(messages,tools)==expected
    assert expected<estimate(messages,tools), 'Unchanged large instructions were already counted by the provider'
    messages.refresh()
    assert estimate_request(messages,tools)==expected, 'An identical rebuild must not charge again'
    assert estimate_request(messages,[{'type':'function','function':{'name':'different'}}])==estimate(messages,[{'type':'function','function':{'name':'different'}}])


def test_refresh_usage_bound_counts_duplicate_additions_and_rejects_untracked_prefix_changes():
    from app.services.prompt_projection import ContextMessages
    from app.services.context_policy import estimate_request,estimate
    common={'role':'system','content':'unchanged '*5000};repeated={'role':'system','content':'Fresh repeated fact'}
    old=[common,repeated];messages=ContextMessages(copy.deepcopy(old));messages.base_count=2
    messages.usage_anchor=(copy.deepcopy(old),[],5000)
    messages.rebuild=lambda:[copy.deepcopy(common),*([copy.deepcopy(repeated)]*3)]
    messages.refresh()
    assert messages.usage_anchor[2]==5000+estimate([repeated,repeated]), 'Each extra occurrence costs tokens'
    assert estimate_request(messages,[])==messages.usage_anchor[2]+estimate([])
    messages[0]={'role':'system','content':'untracked caller edit'}
    messages.rebuild=lambda:[{'role':'system','content':'different rebuilt context'}]
    messages.refresh()
    assert estimate_request(messages,[])==estimate(messages,[]), 'A stale anchor cannot authorize unrelated prefix edits'


@pytest.mark.parametrize("source", ["meeting", "qq"])
def test_new_turn_does_not_scan_archived_dialogue_or_start_compaction(monkeypatch, source):
    def unexpected(*args, **kwargs):
        pytest.fail("Ordinary reply requested archive data without a model tool call")

    monkeypatch.setattr(checkpoint, "context_rows", unexpected)
    monkeypatch.setattr(checkpoint, "live_summary", unexpected)
    monkeypatch.setattr(turn.memory, "pins", unexpected)
    monkeypatch.setattr(compress, "maybe_compress", unexpected)
    messages, _ = capture(monkeypatch, source=source)
    assert [m["role"] for m in messages if m["role"] != "system"] == ["user"]
