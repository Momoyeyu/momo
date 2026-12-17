"""A gold bookmark acknowledges a real top-ranked pin on an owner's local turn."""

import json

from fastapi.testclient import TestClient

from app import main
from app.api import chat, meeting, onboarding
from app.core import db, state
from app.services import coordinator, intro, llm, memory


def test_pin_search_does_not_mark_loose_matches_foreign_or_revoked_pins():
    pin = memory.add_memory("周六搭轮渡去看海", pinned=True)
    memory.add_memory("后天搭轮渡去学校")
    receipt = memory.PinSearch()
    with receipt.observe():
        assert memory.search_memories("晴天") == []
        assert len(memory.search_memories("后天搭轮渡去学校")) == 2
        assert memory.pins()
        with memory.audience_scope("qq:friend"):
            memory.add_memory("海边敲门", pinned=True)
            assert memory.search_memories("海边敲门")
    assert not receipt.consume()
    memory.search_memories("周六搭轮渡去看海")
    assert not receipt.consume()
    with receipt.observe():
        memory.search_memories("周六搭轮渡去看海")
    memory.set_pinned(pin["id"], False)
    assert not receipt.consume()
    memory.set_pinned(pin["id"], True)
    for first_hit in (True, False):
        with receipt.observe():
            memory.search_memories("周六搭轮渡去看海")
        assert receipt.consume() is first_hit


def test_real_search_attaches_one_boolean_to_a_local_reply_without_leaking_memory(monkeypatch):
    core = coordinator.Coordinator()
    for module in (main, chat, meeting, onboarding, coordinator):
        monkeypatch.setattr(module, "runtime", core)
    cfg = state.load()
    cfg["settings"]["llm"] = {"url": "https://example.test", "model": "test", "key": ""}
    state.write_state(cfg)
    with db.tx() as conn:
        intro._save(conn, {"version": 1, "phase": "completed", "legacy": True, "languageConfirmed": True})

    pin = memory.add_memory("海边那家有秘密口令的书店", pinned=True)
    def model(_config, messages, **_kwargs):
        if not any(m["role"] == "tool" for m in messages):
            yield {"type": "tool_calls", "calls": [{"id": "lookup", "type": "function",
                   "function": {"name": "memory_search", "arguments": '{"query":"书店"}'}}]}
            return
        assert pin["content"] in next(m["content"] for m in messages if m["role"] == "tool")
        yield {"type": "text", "delta": "那就明天吧。一起去！"}

    monkeypatch.setattr(llm, "chat_stream", model)
    with TestClient(main.app) as client:
        owner = {"clientId": "bookmark-test"}
        owner["leaseId"] = client.post("/api/meeting/enter", json=owner).json()["leaseId"]
        response = client.post("/api/chat", json={**owner, "text": "还记得那个地方吗？"})
        frames = [json.loads(row[6:]) for row in response.text.splitlines() if row.startswith("data: ")]
        assert frames[-1]["t"] == "done"
        assert frames[0]["t"] == "sentence" and frames[0]["recalledPin"] is True
        assert all("recalledPin" not in frame for frame in frames[1:])
        assert pin["content"] not in response.text and pin["id"] not in response.text
