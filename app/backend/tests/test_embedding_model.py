"""Opt-in real bundled resources, always using the isolated test database.

MOMO_TEST_BUNDLED_MODEL=1 uv run pytest tests/test_embedding_model.py -q
"""
import json
import os
from pathlib import Path
import socket

import pytest

from app.core import embed
from app.services import memory

pytestmark = [pytest.mark.bundled_model, pytest.mark.skipif(
    os.environ.get('MOMO_TEST_BUNDLED_MODEL') != '1', reason='opt-in real bundled model')]


@pytest.fixture(scope="module", autouse=True)
def isolated_model():
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(embed, "_worker", embed.EmbeddingWorker())
        yield
        embed.shutdown()


def test_offline_multilingual_recall_uses_bundled_model(monkeypatch):
    def no_network(*args, **kwargs):
        raise AssertionError('Bundled embedding must not open a network connection')
    monkeypatch.setattr(socket, 'create_connection', no_network)
    monkeypatch.setattr(memory, 'schedule_index', lambda: None)
    fixture = json.loads((Path(__file__).parent / 'fixtures/embedding_recall.json').read_text())
    ids = [memory.add_memory(content)['id'] for content in fixture['memories']]
    memory.rebuild_index()
    assert memory.index_status()['indexed'] == 20
    for case in fixture['queries']:
        hits = memory.search_memories(case['query'])
        assert ids[case['expected']] in [hit['id'] for hit in hits], case
    assert embed.status()['state'] == 'loaded'


def test_corrupt_bundled_model_degrades_without_network(tmp_path, monkeypatch):
    root = tmp_path / 'corrupt-model'
    root.mkdir()
    (root / 'model_quantized.onnx').write_bytes(b'broken')
    (root / 'manifest.json').write_text(json.dumps({'model_identity':embed.MODEL_ID,'files':[
        {'path':'model_quantized.onnx','size_bytes':6,'sha256':'wrong'}]}))
    monkeypatch.setattr(embed, 'resource_dir', lambda: root)
    assert embed.embed('test') is None
    assert 'checksum failed' in embed.status()['error']


@pytest.mark.parametrize("pin, query", [
    ("第一次见面，你让我叫你「阿梨」。", "称呼"),
    ("When we met, you asked me to call you Robin.", "what should I call the player?"),
    ("初めて会った日、「ミオ」って呼ぶことにした。", "ユーザーの呼び方"),
])
def test_reunion_and_unrelated_questions_keep_their_own_evidence(pin, query):
    fixture = json.loads((Path(__file__).parent / 'fixtures/embedding_recall.json').read_text())
    first = memory.add_memory(pin, pinned=True)
    # Exclude the old fixture's own nickname, keep the other topics and names.
    ids = {i: memory.add_memory(text)["id"] for i, text in enumerate(fixture["memories"]) if i != 1}
    with memory.audience_scope("qq:other"):
        private = memory.add_memory(query, pinned=True)
    memory.rebuild_index()
    hits = memory.search_memories(query)
    assert first["id"] in [row["id"] for row in hits]
    assert private["id"] not in [row["id"] for row in hits]
    for case in fixture["queries"]:
        if case["expected"] in ids:
            results = memory.search_memories(case["query"])
            assert ids[case["expected"]] == results[0]["id"], case
    assert embed.status()["state"] == "loaded"
