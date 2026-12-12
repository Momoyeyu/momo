import copy
import json
import threading
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.core import state
from app.services import checkpoint, coordinator, extend, mcp_settings_tool, preferences_tools, state as settings


@pytest.fixture
def reconcile(monkeypatch):
    events, snapshots = [], []
    runtime = SimpleNamespace(condition=threading.RLock(), started=True, owns_local_run=lambda run: run == "mcp-run")
    monkeypatch.setattr(coordinator, "runtime", runtime)
    monkeypatch.setattr(extend, "configure", lambda entries: snapshots.append(copy.deepcopy(entries)))
    token = coordinator.current_run.set("mcp-run")
    try:
        with preferences_tools.invocation("mcp-run", checkpoint.generation(), mcp_settings_tool.NAME, events.append,
                                          session=runtime, notify=settings.notify):
            yield events, snapshots
    finally:
        coordinator.current_run.reset(token)


def execute(action, **fields):
    _, _, handler = preferences_tools.tool_specs()[mcp_settings_tool.NAME]
    return handler({"action": action, **fields})


def test_mcp_tool_adds_updates_and_removes_normal_settings_records(reconcile):
    events, snapshots = reconcile
    original = state.load()
    original["settings"]["llm"]["key"] = "other-setting-secret"
    state.write_state(original)
    assert execute("list")["connections"] == []

    saved = execute("add", name="手册", endpoint="http://127.0.0.1:9101/mcp")
    assert saved == {"ok": True, "status": "saved", "action": "add", "connection": {
        "name": "手册", "transport": "http", "enabled": True, "hasCredentials": False,
    }}
    assert execute("list")["connections"] == [saved["connection"]]
    assert snapshots[-1][0]["endpoint"] == "http://127.0.0.1:9101/mcp"

    execute("update", name="手册", newName="Guide", enabled=False,
            transport="sse", endpoint="https://mcp.example.test/sse")
    current = state.load()
    assert current["settings"]["extensions"] == snapshots[-1]
    assert current["settings"]["llm"]["key"] == "other-setting-secret"
    assert execute("list")["connections"] == [{
        "name": "Guide", "transport": "sse", "enabled": False, "hasCredentials": False,
    }]
    assert snapshots[-1][0]["endpoint"] == "https://mcp.example.test/sse"
    execute("update", name="Guide", enabled=False)
    assert len(snapshots) == 2  # No repeat persistence or reconcile for an identical update.

    assert execute("remove", name="Guide")["status"] == "saved"
    assert state.load()["settings"]["extensions"] == snapshots[-1] == []
    assert events == [{"t": "settings_changed", "patch": {}, "extensionsChanged": True}] * 3


def test_existing_secrets_and_grants_stay_private_and_remain_in_settings(reconcile):
    current = state.load()
    remote = {"name": "Remote", "transport": "http", "enabled": True, "command": "", "args": [],
              "env": {}, "endpoint": "https://mcp.example.test/mcp?api_token=private",
              "headers": {"Authorization": "Bearer private", "X-Api-Key": "private"},
              "declaredPermissions": ["mcp.tools"], "grantedPermissions": ["mcp.tools"]}
    local = {"name": "Local", "transport": "stdio", "enabled": False, "command": "private-command",
             "args": ["private-path"], "env": {"TOKEN": "private"}, "endpoint": "", "headers": {},
             "declaredPermissions": ["mcp.tools"], "grantedPermissions": []}
    current["settings"]["extensions"] = [remote, local]
    state.write_state(current)
    listing = execute("list")
    assert [item["hasCredentials"] for item in listing["connections"]] == [True, True]
    with pytest.raises(preferences_tools.PreferencesError, match="authenticated connection"):
        execute("update", name="Remote", endpoint="https://different.example.test/mcp")
    with pytest.raises(preferences_tools.PreferencesError, match="local commands"):
        execute("update", name="Local", transport="http", endpoint="https://mcp.example.test/mcp")
    switched = execute("update", name="Local", enabled=True)
    removed = execute("update", name="Remote", enabled=False)
    assert "private" not in json.dumps([listing, switched, removed, reconcile[0]])
    assert state.load()["settings"]["extensions"] == [
        {**remote, "enabled": False},
        {**local, "enabled": True},
    ]
    # The existing MCP grant remains authoritative after enabling.
    from app.core.mcp import _entries
    assert _entries(state.load()["settings"]["extensions"]) == {}


@pytest.mark.parametrize(("action", "fields"), [
    ("add", {"name": "Tools", "endpoint": "file:///tmp/mcp"}),
    ("add", {"name": "Tools", "endpoint": "https://name:pass@mcp.example.test/mcp"}),
    ("add", {"name": "Tools", "endpoint": "https://mcp.example.test/mcp?token=private"}),
    ("add", {"name": "Tools", "endpoint": "https://mcp.example.test:99999/mcp"}),
    ("add", {"name": "Tools", "transport": "stdio", "command": "node"}),
    ("update", {"name": "Tools", "headers": {"Authorization": "private"}}),
    ("remove", {"name": "Tools", "enabled": False}),
])
def test_invalid_actions_never_touch_configuration(reconcile, action, fields):
    with pytest.raises((preferences_tools.PreferencesError, ValidationError)):
        execute(action, **fields)
    assert not state.STATE_PATH.exists()
    assert reconcile == ([], [])


def test_duplicate_names_cannot_target_the_wrong_connection(reconcile):
    current = state.load()
    current["settings"]["extensions"] = [
        {"name": name, "transport": "http", "enabled": True, "endpoint": endpoint}
        for name, endpoint in (("Guide", "https://a.example.test/mcp"), ("guide", "https://b.example.test/mcp"))
    ]
    state.write_state(current)
    with pytest.raises(preferences_tools.PreferencesError, match="Multiple MCP connections"):
        execute("update", name="Guide", enabled=False)
    assert state.load() == current
    assert reconcile == ([], [])
    first, second = execute("list")["connections"]
    assert first["ref"] != second["ref"]
    execute("update", name="Guide", ref=second["ref"], enabled=False)
    entries = state.load()["settings"]["extensions"]
    assert [entry["enabled"] for entry in entries] == [True, False]
    with pytest.raises(preferences_tools.PreferencesError, match="connection has changed"):
        execute("remove", name="Guide", ref=second["ref"])


def test_mcp_tool_lists_configured_connections_in_pages(reconcile):
    current = state.load()
    current["settings"]["extensions"] = [
        {"name": f"Tools {index}", "transport": "http", "enabled": True, "endpoint": "https://a.example.test/mcp"}
        for index in range(mcp_settings_tool.PAGE_SIZE + 1)
    ]
    state.write_state(current)
    first = execute("list")
    assert len(first["connections"]) == first["nextOffset"] == mcp_settings_tool.PAGE_SIZE
    second = execute("list", offset=first["nextOffset"])
    assert [entry["name"] for entry in second["connections"]] == [f"Tools {mcp_settings_tool.PAGE_SIZE}"]
    assert second["nextOffset"] is None
