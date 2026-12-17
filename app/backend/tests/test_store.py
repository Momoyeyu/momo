"""state 读写 + 默认值归一化（持久化文件 = data/momo.yaml）。"""
from __future__ import annotations

import yaml
from fastapi.testclient import TestClient

from app.core import state as store
from app.main import app


def test_get_state_empty_returns_empty_dict():
    assert store.read_state() is None
    assert store.get_state() == {}


def test_write_then_read_normalized():
    store.write_state({"settings": {"general": {"lang": "en"}}, "custom": {"x": 1}})
    s = store.get_state()
    # 已有字段保留
    assert s["settings"]["general"]["lang"] == "en"
    # 缺失字段补默认值
    assert s["settings"]["general"]["dialogOpacity"] == 66
    assert s["settings"]["llm"] == {"url": "", "key": "", "model": "", "thinking": False}
    # 人设不属于配置（唯一来源 resources/soul.md）
    assert "persona" not in store.DEFAULT_STATE
    # 未知字段透传
    assert s["custom"] == {"x": 1}


def test_normalize_tolerates_junk():
    s = store.normalize_state({"custom": "oops"})
    assert s["custom"] == "oops"  # 非 None 值原样透传（容错，不强行纠正类型）


def test_persona_lives_in_soul_file_not_config():
    """人设不在配置里，而在 resources/soul.md：用户改不到，开发者直接编辑文件。"""
    assert "persona" not in store.DEFAULT_STATE
    from app.services import prompt

    soul = prompt.load_soul()
    assert soul, "soul 文件应存在且非空"
    assert prompt.SOUL_PATH.name == "soul.md"


def test_put_state_roundtrip():
    """PUT 整体写入、GET 归一化回吐。"""
    client = TestClient(app)
    r = client.put(
        "/api/state",
        json={
            "settings": {"general": {"lang": "en"}},
            "legacy": {"name": "momo"},
        },
    )
    assert r.status_code == 204
    r = client.get("/api/state")
    assert r.status_code == 200
    s = r.json()
    assert s["settings"]["general"]["lang"] == "en"
    assert s["settings"]["general"]["dialogOpacity"] == 66
    assert s["avatarId"] == "momo-k1" and "avatars" not in s


def test_get_state_endpoint_empty():
    client = TestClient(app)
    r = client.get("/api/state")
    assert r.status_code == 200
    assert r.json() == {}


def test_revision_checked_editor_rejects_a_stale_write_and_preserves_opaque_settings():
    client = TestClient(app)
    store.write_state({"future": {"sentinel": 42}, "settings": {"llm": {"key": "kept"}}})
    before = client.get("/api/state")
    revision = before.headers["x-momo-settings-revision"]
    updated = client.patch("/api/state", headers={"If-Match": f'"{revision}"'},
                           json={"general": {"voiceVolume": 68, "voiceMuted": False}})
    assert updated.status_code == 204
    assert updated.headers["x-momo-settings-revision"] != revision
    stale = client.patch("/api/state", headers={"If-Match": revision}, json={"general": {"voiceVolume": 13}})
    assert stale.status_code == 409
    assert client.put("/api/state", headers={"If-Match": revision}, json={}).status_code == 409
    assert client.patch("/api/state", json={"general": {"voiceVolume": 2}}).status_code == 422
    saved = client.get("/api/state").json()
    assert saved["settings"]["general"]["voiceVolume"] == 68
    assert saved["settings"]["llm"]["key"] == "kept"
    assert saved["future"] == {"sentinel": 42}


def test_settings_delta_cannot_bypass_vision_verification():
    client = TestClient(app)
    initial = client.get("/api/state")
    request = {"llm": {"url": "https://example.test", "model": "synthetic", "vision": True}}
    response = client.patch("/api/state", headers={"If-Match": initial.headers["x-momo-settings-revision"]},
                            json=request)
    assert response.status_code == 400
    assert store.get_state() == {}


def test_state_persisted_as_momo_yaml():
    """PUT 落盘为 data/momo.yaml（YAML 明文）；HTTP 层载荷仍是 JSON。"""
    assert store.STATE_PATH.name == "momo.yaml"
    client = TestClient(app)
    r = client.put(
        "/api/state",
        json={"legacy": {"name": "桃"}, "custom": {"x": 1}},
    )
    assert r.status_code == 204
    raw = store.STATE_PATH.read_text(encoding="utf-8")
    assert "name: 桃" in raw  # YAML 明文
    assert yaml.safe_load(raw) == {"legacy": {"name": "桃"}, "custom": {"x": 1}}
    # 读回走同一文件
    assert store.get_state()["legacy"]["name"] == "桃"


def test_read_state_tolerates_corrupt_yaml():
    store.STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    store.STATE_PATH.write_text("a: [1, 2", encoding="utf-8")  # 非法 YAML
    assert store.read_state() is None
    assert store.get_state() == {}
    store.STATE_PATH.write_text("settings: {general: {lang: !!bool invalid}}", encoding="utf-8")
    assert store.read_state() is None
    assert store.load()["settings"]["general"]["lang"] == "zh"


def test_read_state_non_mapping_returns_none():
    """YAML 合法但顶层不是 mapping（如裸列表/字符串）→ 视为无数据。"""
    store.STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    store.STATE_PATH.write_text("- just\n- a\n- list\n", encoding="utf-8")
    assert store.read_state() is None
    assert store.get_state() == {}


def test_state_snapshot_isolated_and_tracks_external_replacements(monkeypatch):
    store.write_state({"settings": {"general": {"lang": "en"}}, "avatarId": "momo-k2"})
    parse = yaml.safe_load
    calls = []

    def count_parse(text):
        calls.append(1)
        return parse(text)

    monkeypatch.setattr(yaml, "safe_load", count_parse)
    store.load()["settings"]["general"]["lang"] = "fr"
    store.get_state()["avatarId"] = "momo-k1"
    store.read_state()["avatarId"] = "draft"
    assert store.get_state()["settings"]["general"]["lang"] == "en"
    assert store.load()["avatarId"] == "momo-k2"
    assert store.read_state()["avatarId"] == "momo-k2"
    assert len(calls) == 1
    replacement = store.STATE_PATH.with_suffix(".tmp")
    replacement.write_text(store.STATE_PATH.read_text().replace("lang: en", "lang: ja"))
    replacement.replace(store.STATE_PATH)
    assert store.load()["settings"]["general"]["lang"] == "ja"
    store.STATE_PATH.unlink()
    assert store.get_state() == {}
    assert store.load()["settings"]["general"]["lang"] == "zh"


def test_fresh_install_ships_no_initial_memories():
    """回归保护：新装不带任何初始记忆，全部由用户自己添加。

    历史上出厂状态种过示例偏好与初始记忆（前端 DEFAULT_PINS，随 momo.db 迁移进了 DB），
    偏好功能已整体删除、初始记忆也已清空 —— 这条用例钉住它，谁再种回来就会红。
    """
    from app.services import memory

    assert "persona" not in store.load()  # 人设不在配置里（唯一来源是 resources/soul.md）
    assert memory.list_memories() == []


def test_default_state_has_no_stale_pins_key():
    """旧格式的 pins 键（初始记忆）已废弃：State 模型里没有它，也不该再回去。"""
    st = store.load()
    assert "pins" not in st


def test_migrate_builtin_services_removes_remote_credentials_and_keeps_user_settings():
    old = {
        "settings": {
            "llm": {"url": "https://api.deepseek.com", "key": "keep", "model": "deepseek-chat"},
            "tts": {"url": "http://tts.local", "key": "keep-tts", "voice": "mine.wav"},
            "asr": {"mode": "openai", "url": "http://old-asr", "key": "retire"},
            "embedding": {"url": "http://old-embedding", "key": "retire-too", "model": "old"},
            "general": {"voiceInput": False, "lang": "ja"},
        },
        "custom": {"preserve": True},
    }
    s = store.normalize_state(old)
    assert "asr" not in s["settings"]
    assert "embedding" not in s["settings"]
    assert s["settings"]["llm"] == {"url": "https://api.deepseek.com", "key": "keep", "model": "deepseek-chat", "thinking": False}
    assert s["settings"]["tts"]["voice"] == "mine.wav"
    assert s["settings"]["general"]["voiceInput"] is False
    assert s["settings"]["general"]["lang"] == "ja"
    assert s["custom"] == old["custom"]
    assert old["settings"]["asr"]["key"] == "retire"  # No in-place mutation.


def test_put_retired_services_does_not_persist_their_credentials():
    client = TestClient(app)
    assert client.put('/api/state', json={"settings": {
        "asr": {"url": "http://old", "key": "retired-asr-secret"},
        "embedding": {"url": "http://old", "key": "retired-embedding-secret"},
        "llm": {"thinking": True},
    }}).status_code == 204
    text = store.STATE_PATH.read_text()
    assert "retired-asr-secret" not in text
    assert "retired-embedding-secret" not in text
    assert store.load()["settings"]["llm"]["thinking"] is True


def test_startup_retires_legacy_service_secrets_from_existing_yaml():
    # Simulate a file produced by the previous application version.
    store.STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    store.STATE_PATH.write_text(yaml.safe_dump({"settings": {
        "asr": {"key": "retired-old-key", "mode": "openai"},
        "embedding": {"key": "retired-vector-key"},
        "llm": {"url": "https://api.deepseek.com", "key": "keep-key"},
        "general": {"voiceInput": False},
    }}))
    with TestClient(app) as client:
        assert client.get('/api/state').status_code == 200
        persisted = store.STATE_PATH.read_text()
        assert 'retired-old-key' not in persisted
        assert 'retired-vector-key' not in persisted
        assert store.load()['settings']['llm']['key'] == 'keep-key'
        assert store.load()['settings']['general']['voiceInput'] is False

def test_legacy_appearance_is_projected_without_mutating_the_original():
    store.STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    for selected in ("builtin", "custom", None, {}, "momo-k2"):
        legacy = {"avatarId": selected, "avatars": [{"id": "custom"}], "future": {"value": 4}}
        store.STATE_PATH.write_text(yaml.safe_dump(legacy), encoding="utf-8")
        expected = "momo-k2" if selected == "momo-k2" else "momo-k1"
        assert store.read_state() == {"avatarId": expected, "future": {"value": 4}}
        assert store.get_state()["avatarId"] == expected
        assert yaml.safe_load(store.export_yaml()) == store.read_state()
        assert yaml.safe_load(store.STATE_PATH.read_text()) == legacy
        store.patch_state({"general": {"lang": "en"}})
        saved = yaml.safe_load(store.STATE_PATH.read_text())
        assert saved["avatarId"] == expected and "avatars" not in saved
        assert saved["future"] == legacy["future"]


def test_profile_writes_reject_unknown_ids_and_removed_catalogs_atomically():
    client = TestClient(app)
    store.write_state({"future": {"value": 12}, "avatarId": "momo-k2"})
    before = client.get("/api/state")
    headers = {"If-Match": before.headers["x-momo-settings-revision"]}
    for invalid in ({"avatarId": "old-import"}, {"avatarId": "builtin"}, {"avatars": []}):
        assert client.put("/api/state", json=invalid).status_code == 400
        patch = {"general": {"lang": "ja"}, **invalid}
        assert client.patch("/api/state", headers=headers, json=patch).status_code == 422
    assert client.get("/api/state").json() == before.json()
    assert client.patch("/api/state", headers=headers, json={"avatarId": "momo-k1"}).status_code == 204
    assert store.load()["avatarId"] == "momo-k1"
