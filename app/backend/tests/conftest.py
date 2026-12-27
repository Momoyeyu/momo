"""测试公共 fixture：把数据文件重定向到 tmp_path，隔离真实 backend/data。"""

from __future__ import annotations

import pytest

from app.core import db, state
from app.services import llm
from app.services import checkpoint, memory
from app.core import embed, qq_media


def pytest_addoption(parser):
    parser.addoption("--qq-package", help="Run QQ protocol integration tests against this signed .momomod")


@pytest.fixture(autouse=True)
def scripted_provider(monkeypatch):
    """Use the injected transport only for tests that explicitly replace the model."""
    from app.services import pi_transport
    original = llm.chat_stream, llm.httpx.stream
    monkeypatch.setattr(pi_transport, 'callback_model', lambda: (llm.chat_stream, llm.httpx.stream) != original)


@pytest.fixture(autouse=True)
def isolated_data(tmp_path, monkeypatch, request):
    monkeypatch.setattr(state, "DATA_DIR", tmp_path)
    monkeypatch.setattr(state, "STATE_PATH", tmp_path / "momo.yaml")
    # A prior TestClient may have closed its profile. Direct service tests
    # also start from a fresh usable lifetime, without launching any codec.
    qq_media.start()
    memory.shutdown_index()
    db.reset()
    monkeypatch.setattr(memory, "schedule_index", lambda: None)
    if request.node.get_closest_marker("bundled_model") is None:
        monkeypatch.setattr(embed, "embed", lambda *a, **k: None)
    yield
    memory.shutdown_index()
    db.reset()


def add_turn(user: str, assistant: str, at: str = "2025-01-01T00:00:00+00:00"):
    """测试助手：向 live 会话落一对 user/assistant（模拟已完成的回合）。"""
    gen = checkpoint.generation()
    checkpoint.begin_turn(user, gen, at)
    checkpoint.append_sentence(assistant, gen, at)
    checkpoint.acknowledge(checkpoint.current_run(gen, at), assistant, gen)
    checkpoint.finish_turn(gen, at)


def configured_native_social(store, **changes):
    """Seed an authenticated account for policy tests, without any QQ login.

    Real connection admission is covered in test_qq_managed_connection; these
    tests start from its persisted enabled-account state and exercise policy.
    """
    # Seed an account whose player has already selected a contact scope.
    values = {"accountId": "qq-main", "expectedSelfId": "10001", "ownerOnly": False, **changes}
    enabled = values.pop("enabled", True)
    store.put("qq", {**values, "enabled": False})
    data = store._read()
    data["qq"]["enabled"] = enabled
    store._write(data)
    return store.get("qq")


@pytest.fixture
def enabled_qq_mod(monkeypatch, tmp_path):
    """The account/transport fixtures exercise an already enabled QQ integration."""
    from app.services import mods
    monkeypatch.setattr(mods, "integration_version", lambda ident: (1, 1, 8) if ident == "momo.qq" else ())
    existing = mods.integration_root
    monkeypatch.setattr(mods, "integration_root", lambda ident: tmp_path if ident == "momo.qq" else existing(ident))


@pytest.fixture
def enabled_minecraft_mod(monkeypatch, tmp_path):
    from app.services import mods
    existing = mods.integration_root
    monkeypatch.setattr(mods, "integration_root", lambda ident: tmp_path if ident == "momo.minecraft" else existing(ident))


def set_qq_owner(store, peer_id, snapshot=None):
    account = snapshot if snapshot is not None else store.get("qq")
    return store.set_owner("qq", peer_id, account_id=account["accountId"],
                           expected_self_id=account["expectedSelfId"], policy_revision=account["policyRevision"])


@pytest.fixture
def advertised_game_tools(monkeypatch):
    """Exercise game delivery policies with the same declared schema the model normally sees."""
    from app.services import computer_tools
    monkeypatch.setattr(computer_tools, 'declarations', lambda *_:[
        computer_tools._minecraft_declaration(['stop','submit','task','observe'])
    ])
