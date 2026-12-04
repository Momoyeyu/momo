"""测试公共 fixture：把数据文件重定向到 tmp_path，隔离真实 backend/data。"""

from __future__ import annotations

import pytest

from app.core import db, state
from app.services import checkpoint, memory
from app.core import embed


@pytest.fixture(autouse=True)
def isolated_data(tmp_path, monkeypatch, request):
    monkeypatch.setattr(state, "DATA_DIR", tmp_path)
    monkeypatch.setattr(state, "STATE_PATH", tmp_path / "momo.yaml")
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
    values = {"accountId": "qq-main", "expectedSelfId": "10001", **changes}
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
    existing = mods.integration_root
    monkeypatch.setattr(mods, "integration_root", lambda ident: tmp_path if ident == "momo.qq" else existing(ident))


@pytest.fixture
def enabled_minecraft_mod(monkeypatch, tmp_path):
    from app.services import mods
    existing = mods.integration_root
    monkeypatch.setattr(mods, "integration_root", lambda ident: tmp_path if ident == "momo.minecraft" else existing(ident))


@pytest.fixture
def owner_proof_channel(monkeypatch):
    """Isolate account storage tests from the native QQ transport."""
    import hashlib
    from app.services.social import SocialAccounts

    def request(store, method, params):
        if method == "qq.runtime.watchOwnerProof":
            return {"ready": True, "hostInstance": "proof-fixture"}
        assert method == "qq.runtime.ownerProofStatus"
        return {"listening": True}

    monkeypatch.setattr(SocialAccounts, "_proof_rpc", request)

    def deliver(store, sender, code):
        account = store._account("qq")
        pending = account["ownerChallenge"]
        store.handle_owner_proof({
            "accountId": account["accountId"], "selfId": account["expectedSelfId"],
            "peerId": pending["peerId"], "senderPeerId": sender,
            "proofHash": hashlib.sha256(code.encode()).hexdigest(),
            "hostInstance": "proof-fixture",
        })

    return deliver
