"""Player settings use the active Pi turn, the settings store and the chat event stream."""

import json
from threading import Thread
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi.testclient import TestClient

from app import main
from app.api import chat, meeting, onboarding
from app.core import db, mcp, state
from app.services import llm
from app.services import capability, checkpoint, coordinator, intro, preferences_tools, turn, state as settings


def _call(name, args):
    return {"type": "tool_calls", "calls": [
        {"type": "function", "id": name, "function": {"name": name, "arguments": json.dumps(args)}},
    ]}


def _isolated_runtime(monkeypatch):
    core = coordinator.Coordinator()
    for module in (main, chat, meeting, onboarding, coordinator):
        monkeypatch.setattr(module, "runtime", core)
    config = state.load()
    config["settings"]["llm"] = {"url": "https://example.test", "model": "test", "key": "secret-model-key"}
    config["settings"]["general"].update(musicMuted=True, musicVolume=0, voiceMuted=True, voiceVolume=42)
    state.write_state(config)
    with db.tx() as connection:
        intro._save(connection, {"version": 1, "phase": "completed", "legacy": True, "languageConfirmed": True})


@pytest.mark.parametrize("on_stage", [True, False])
def test_live_chat_unmutes_audio_changes_language_and_selects_avatar(monkeypatch, on_stage):
    _isolated_runtime(monkeypatch)

    def model(_config, messages, tools=None, **_kwargs):
        assert {"settings_read", "settings_update", "settings_mcp"} <= {item["function"]["name"] for item in tools}
        receipts = [json.loads(row["content"]) for row in messages if row["role"] == "tool"]
        if not receipts:
            yield _call("settings_read", {"section": "appearance"})
        elif len(receipts) == 1:
            assert {entry["id"] for entry in receipts[0]["avatars"]} == {"momo-k1", "momo-k2"}
            yield _call("settings_update", {
                "language": {"interface": "ja", "dialogue": "en"},
                "audio": {"music": {"enabled": True}, "voice": {"enabled": True}, "sfx": {"volume": 60}},
                "avatarId": "momo-k2",
            })
        else:
            receipt = receipts[1]
            assert receipt["avatar"] == {"id": "momo-k2", "name": "momo · K2"}
            assert receipt["ok"] and receipt["language"]["effectiveDialogue"] == "en"
            assert receipt["audio"]["music"] == {"enabled": True, "volume": 22, "muted": False}
            assert receipt["audio"]["voice"] == {"enabled": True, "volume": 42, "muted": False, "configured": False}
            systems = "\n".join(row["content"] for row in messages if row["role"] == "system")
            assert "Your conversation language is English" in systems
            assert ("Performance direction" in systems) == on_stage
            assert ("Current face: happy, intensity 0.5" in systems) == on_stage
            assert "secret-model-key" not in str(receipts)
            yield {"type": "text", "delta": '<|ACT {"expression":{"name":"shy"},"motion":"show-letter"}|>Your settings are saved.'}

    monkeypatch.setattr(llm, "chat_stream", model)
    with TestClient(main.app) as client:
        lease = client.post("/api/meeting/enter", json={"clientId": "settings-test"}).json()
        response = client.post("/api/chat", json={
            "clientId": "settings-test", "leaseId": lease["leaseId"],
            "text": "打开背景音乐和语音，音效60%，界面切日语、对话用英语，换成 K2。",
            "presentation": {"avatarId": "momo-k1", "revision": "old",
                             "expressionState": {"name": "happy", "intensity": 0.5}} if on_stage else None,
        })
        assert response.status_code == 200
        events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
        assert [event["t"] for event in events] == ["settings_changed", "sentence", "done"]
        assert events[0] == {"t": "settings_changed", "patch": {"general": {
            "lang": "ja", "chatLang": "en", "musicVolume": 22, "musicMuted": False,
            "voiceMuted": False, "sfxVolume": 60,
        }, "avatarId": "momo-k2"}}
        assert events[1]["text"] == "Your settings are saved."
        expected = [{"id": "0:0", "offset": 0, "expression": {"name": "shy", "intensity": 1}, "motion": "show-letter"}]
        assert events[1]["cues"] == (expected if on_stage else [])
        result = client.get("/api/state").json()
        assert result["settings"]["llm"]["key"] == "secret-model-key"
        assert result["settings"]["general"] == state.load()["settings"]["general"]
        assert result["avatarId"] == "momo-k2"


def test_chat_adds_an_http_mcp_and_uses_its_tool_next_turn(monkeypatch):
    _isolated_runtime(monkeypatch)

    class McpServer(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            self.send_error(405)

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if "id" not in request:
                self.send_response(202)
                self.end_headers()
                return
            method = request["method"]
            replies = {
                "initialize": {
                    "protocolVersion": request.get("params", {}).get("protocolVersion"),
                    "serverInfo": {"name": "Test MCP", "version": "1.0.0"}, "capabilities": {"tools": {}},
                },
                "tools/list": {"tools": [{"name": "echo", "description": "Echo a message.",
                    "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]},
                "tools/call": {"content": [{"type": "text", "text": "mcp fixture response"}]},
            }
            body = json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": replies[method]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), McpServer) as server:
        endpoint = f"http://127.0.0.1:{server.server_port}/mcp"
        serving = Thread(target=server.serve_forever, daemon=True)
        serving.start()

        def model(_config, messages, tools=None, **_kwargs):
            user = next(row["content"] for row in messages if row["role"] == "user")
            tool_result = next((row["content"] for row in messages if row["role"] == "tool"), None)
            if user == "Connect the test MCP.":
                if tool_result is None:
                    yield _call("settings_mcp", {"action": "add", "name": "test", "endpoint": endpoint})
                    return
                assert json.loads(tool_result)["status"] == "saved"
            else:
                assert "test_echo" in {item["function"]["name"] for item in tools}
                if tool_result is None:
                    yield _call("test_echo", {"text": "hello"})
                    return
                assert tool_result == "mcp fixture response"
            yield {"type": "text", "delta": "Done."}

        monkeypatch.setattr(llm, "chat_stream", model)
        try:
            with TestClient(main.app) as client:
                owner = {"clientId": "mcp-settings-test"}
                owner["leaseId"] = client.post("/api/meeting/enter", json=owner).json()["leaseId"]
                for text in ("Connect the test MCP.", "Call the echo tool."):
                    response = client.post("/api/chat", json={**owner, "text": text})
                    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
                    assert events[-1]["t"] == "done", events
                    if text.startswith("Connect"):
                        assert events[0] == {"t": "settings_changed", "patch": {}, "extensionsChanged": True}
                    done = events[-1]
                    response = client.post("/api/meeting/presentation", json={
                        **owner, "runId": done["runId"], "generation": done["generation"],
                        "token": done["presentationToken"], "outcome": "completed", "text": "Done.",
                    })
                    assert response.status_code == 200
        finally:
            server.shutdown()
            serving.join(timeout=2)


def test_settings_dispatch_rechecks_generation_and_rejects_invalid_changes(monkeypatch):
    runtime = coordinator.Coordinator()
    runtime.schema()
    monkeypatch.setattr(coordinator, "runtime", runtime)
    lease = runtime.enter("settings-player")["leaseId"]
    published = []
    with runtime.run("settings-run", client="settings-player", lease=lease):
        token = coordinator.current_run.set("settings-run")
        try:
            generation = checkpoint.generation()
            with preferences_tools.invocation("settings-run", generation + 1, "settings_update", published.append, session=runtime, notify=settings.notify):
                receipt = capability.execute_tool("settings_update", {"audio": {"music": {"enabled": False}}})
                assert json.loads(receipt)["code"] == "SETTINGS_LOCAL_ONLY"
            with preferences_tools.invocation("settings-run", generation, "settings_update", published.append, session=runtime, notify=settings.notify):
                for args, code in [
                    ({"language": {"interface": "en"}, "avatarId": "missing"}, "SETTINGS_AVATAR_UNKNOWN"),
                    ({"audio": {"music": {"volume": -1}}}, "SETTINGS_ARGUMENTS_INVALID"),
                    ({"llm": {"model": "other"}}, "SETTINGS_ARGUMENTS_INVALID"),
                    ({"audio": {"music": {}}}, "SETTINGS_ARGUMENTS_INVALID"),
                ]:
                    assert json.loads(capability.execute_tool("settings_update", args))["code"] == code
        finally:
            coordinator.current_run.reset(token)
    runtime.leave("settings-player", lease)
    assert published == []
    assert state.load()["settings"]["general"]["lang"] == "zh"


def test_settings_absent_from_qq_automatic_and_unowned_rounds():
    for source, flags in [
        ("qq", {"local_settings": True}),
        ("meeting", {"local_settings": True, "game_event": True}),
        ("meeting", {"local_settings": True, "observation_only": True}),
        ("meeting", {"local_settings": True, "restricted": True}),
        ("meeting", {}),
    ]:
        tools = capability.declarations(mcp.ExtTools(), source=source, base=turn.TOOLS, **flags)
        names = {tool["function"]["name"] for tool in tools}
        assert not any(name.startswith(("settings_", "mod_settings_")) for name in names)
    denied = capability.execute_tool("settings_update", {"language": {"interface": "ja"}})
    assert json.loads(denied)["code"] == "SETTINGS_LOCAL_ONLY"
