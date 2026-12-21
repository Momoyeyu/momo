"""Recall must depend only on the visible facts for the requesting audience."""

import math

import pytest

from app.core import db, embed
from app.models import vectors
from app.services import memory


def _score(similarity):
    return [similarity, math.sqrt(1 - similarity ** 2)]


def _ids(query):
    return [row["id"] for row in memory.search_memories(query)]


@pytest.mark.parametrize("audience", ["owner", "qq:group:fixture", "qq:private:fixture"])
def test_competing_audience_cannot_change_recall_even_during_indexing(monkeypatch, audience):
    other = "owner" if audience != "owner" else "qq:private:other"
    monkeypatch.setattr(embed, "embed", lambda text, cfg: _score(.85 if text == "中午喜欢到水边散步" else 1))
    with memory.audience_scope(audience):
        wanted = memory.add_memory("中午喜欢到水边散步", pinned=True)
        memory.rebuild_index()
        assert _ids("lunchtime walk") == [wanted["id"]]

    with memory.audience_scope(other):
        private = [memory.add_memory(f"Note {i}: {i*i} points", pinned=True) for i in range(23)]
    with memory.audience_scope(audience):
        assert _ids("lunchtime walk") == [wanted["id"]]
        memory.rebuild_index()
        assert _ids("lunchtime walk") == [wanted["id"]]
        assert _ids(private[0]["content"]) == [wanted["id"]]
    with memory.audience_scope(other):
        hits = _ids("lunchtime walk")
        assert len(hits) == 5 and set(hits) <= {r["id"] for r in private}
        memory.update_memory(private[0]["id"], "revised")
    with memory.audience_scope(audience):
        assert _ids("lunchtime walk") == [wanted["id"]]


def test_weak_time_signal_cannot_overturn_a_semantic_neighbourhood(monkeypatch):
    monkeypatch.setattr(embed, "embed", lambda text, cfg: _score(
        1 if text == "airport" else .813 if text == "记得坐早班车" else .812))
    older = memory.add_memory("记得坐早班车")
    for i in range(12):
        memory.add_memory(f"记录 {i}")
    memory.rebuild_index()
    assert _ids("airport")[0] == older["id"]


def test_close_pin_can_fill_only_the_last_slot_and_a_far_pin_never_does(monkeypatch):
    sims = {"q": 1, "close": .810, "distant": .6}
    monkeypatch.setattr(embed, "embed", lambda text, cfg: _score(sims[text]))
    close = memory.add_memory("close", pinned=True)
    memory.add_memory("distant", pinned=True)
    neighbours = []
    for i in range(8):
        text = f"topic {i}"
        sims[text] = .860 - .009 * i
        neighbours.append(memory.add_memory(text)["id"])
    memory.rebuild_index()
    assert _ids("q") == [*neighbours[:4], close["id"]]
    memory.set_pinned(close["id"], False)
    assert _ids("q") == neighbours[:5]
    memory.set_pinned(close["id"], True)
    memory.delete_memory(close["id"])
    assert _ids("q") == neighbours[:5]


@pytest.mark.parametrize("mode", ["edit", "delete", "audience"])
@pytest.mark.parametrize("available", [True, False])
def test_query_inference_cannot_resurrect_changed_or_hidden_text(monkeypatch, mode, available):
    old = memory.add_memory("secret memory", pinned=True)
    monkeypatch.setattr(embed, "embed", lambda *_: [1., 0.])
    memory.rebuild_index()

    def changed(*_):
        assert not db.conn().in_transaction
        if mode == "edit":
            memory.update_memory(old["id"], "updated")
        elif mode == "delete":
            memory.delete_memory(old["id"])
        else:
            with db.tx() as c:
                c.execute("UPDATE memory_audiences SET audience='qq:other' WHERE memory_id=?", (old["id"],))
        return [1., 0.] if available else None

    monkeypatch.setattr(embed, "embed", changed)
    assert not memory.search_memories("secret")


def test_hidden_or_invalidated_vectors_do_not_use_up_visible_neighbour_slots(monkeypatch):
    monkeypatch.setattr(embed, "embed", lambda text, cfg: _score(.8 if text == "valid" else 1))
    visible = memory.add_memory("valid")
    memory.rebuild_index()
    with db.tx() as c:
        for i in range(19):
            vectors.put(c, f"orphan-{i}", [1., 0.])
    assert _ids("query") == [visible["id"]]


def test_no_corpus_read_for_a_warm_semantic_search(monkeypatch):
    monkeypatch.setattr(embed, "embed", lambda *_: [1., 0.])
    pin = memory.add_memory("tea", pinned=True)
    memory.rebuild_index()

    def reject_scan(*_args, **_kwargs):
        pytest.fail("a warm search must only materialize this audience's nearest neighbours")

    monkeypatch.setattr(memory.memories, "all_rows", reject_scan)
    assert _ids("afternoon") == [pin["id"]]


def test_inference_cannot_cross_a_profile_replacement(monkeypatch, tmp_path):
    from app.core import state
    memory.add_memory("first profile")

    def replace(*_):
        db.reset()
        monkeypatch.setattr(state, "DATA_DIR", tmp_path / "replacement")
        memory.add_memory("second profile")
        return None

    monkeypatch.setattr(embed, "embed", replace)
    assert _ids("profile") == []
