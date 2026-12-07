"""Manage the player's MCP connection records through Pi."""

from __future__ import annotations

from collections import Counter
import hmac
import json
import secrets
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import Field

from . import preferences_tools

NAME = "settings_mcp"
DESCRIPTION = (
    "List MCP connections or change them at the local player's explicit request. "
    "Use list to find a configured name. Add an HTTP or SSE address supplied by the player. "
    "To change a connection, pass its name and only the fields to update. Set enabled to enable or disable. "
    "When a name occurs more than once, include the selected ref from list. "
    "Use remove only when the player requests deletion. Use the MCP settings screen for credentials and local commands. "
    "A saved connection is not a connectivity check. Its tools become available on a later turn if the connection succeeds."
)
PAGE_SIZE = 30
REMOTE_TRANSPORTS = {"http", "sse"}
_REFERENCE_KEY = secrets.token_bytes(32)


class McpRequest(preferences_tools.Arguments):
    action: Literal["list", "add", "update", "remove"]
    name: Annotated[str, Field(max_length=128)] | None = None
    newName: Annotated[str, Field(max_length=128)] | None = None
    transport: Literal["http", "sse"] | None = None
    endpoint: Annotated[str, Field(max_length=2048)] | None = None
    enabled: bool | None = None
    offset: Annotated[int, Field(ge=0)] | None = None
    ref: Annotated[str, Field(pattern=r"^[0-9a-f]{24}$")] | None = None


PARAMETERS = McpRequest.model_json_schema()


def _error(message):
    return preferences_tools.PreferencesError("SETTINGS_MCP_INVALID", message)


def _name(value):
    name = value.strip()
    if not name or not all(char.isprintable() for char in name):
        raise _error("Enter a valid MCP connection name.")
    return name


def _endpoint(value):
    endpoint = value.strip()
    try:
        parts = urlsplit(endpoint)
        valid = (parts.scheme in {"http", "https"} and parts.hostname
                 and parts.port != 0 and parts.username is None and parts.password is None)
    except ValueError:
        valid = False
    if not valid or any(char.isspace() or not char.isprintable() or char in "\\?#" for char in endpoint):
        raise _error("Enter an HTTP or HTTPS MCP endpoint. Use MCP settings for addresses with credentials or query parameters.")
    return endpoint


def _extensions(state):
    entries = state["settings"]["extensions"]
    if not isinstance(entries, list):
        raise _error("The stored MCP configuration needs repair in Settings.")
    return entries


def _matches(entries, name):
    return [index for index, entry in enumerate(entries)
            if isinstance(entry, dict) and _name_key(entry) == name.casefold()]


def _name_key(entry):
    return str(entry.get("name") or "").strip().casefold()


def _reference(index, entry):
    # Bind a duplicate-name selection to this exact record and position
    # without publishing credentials or a digest suitable for guessing them.
    body = json.dumps([index, entry], sort_keys=True, ensure_ascii=False).encode()
    return hmac.digest(_REFERENCE_KEY, body, "sha256").hex()[:24]


def _summary(entry):
    transport = entry.get("transport")
    return {
        "name": entry.get("name") if isinstance(entry.get("name"), str) else "",
        "transport": transport if transport in ("stdio", "http", "sse") else "unknown",
        "enabled": entry.get("enabled") is True,
        "hasCredentials": bool(entry.get("headers") or entry.get("env")),
    }


def _editor(params):
    action = params["action"]
    name = _name(params["name"])
    fields = {key: params[key] for key in ("transport", "enabled") if key in params}
    if "endpoint" in params:
        fields["endpoint"] = _endpoint(params["endpoint"])
    if "newName" in params:
        fields["name"] = _name(params["newName"])
    if action == "update" and not fields:
        raise _error("Specify a setting to change.")

    def edit(current):
        entries = _extensions(current)
        matches = _matches(entries, name)
        if action == "add":
            if matches:
                raise _error("An MCP connection with this name already exists.")
            record = {"name": name, "transport": "http", "enabled": True, "command": "",
                      "args": [], "env": {}, "endpoint": "", "headers": {}, **fields}
            entries.append(record)
        else:
            if "ref" in params:
                matches = [index for index in matches if _reference(index, entries[index]) == params["ref"]]
                if not matches:
                    raise _error("This MCP connection has changed. Use the list action again.")
            if len(matches) > 1:
                raise _error("Multiple MCP connections have this name. Include the ref from list.")
            if not matches:
                raise _error("No MCP connection matches that name. Use the list action.")
            index = matches[0]
            if action == "remove":
                record = entries.pop(index)
            else:
                record = _updated_record(entries, index, fields)
                entries[index] = record
        return {"ok": True, "status": "saved", "action": action, "connection": _summary(record)}

    return edit


def _updated_record(entries, index, fields):
    original = entries[index]
    if "name" in fields and any(other != index for other in _matches(entries, fields["name"])):
        raise _error("An MCP connection with this name already exists.")
    connection_changed = any(original.get(key) != fields[key] for key in ("transport", "endpoint") if key in fields)
    if connection_changed and original.get("transport") not in REMOTE_TRANSPORTS:
        raise _error("Edit local commands and transport in MCP settings.")
    if connection_changed and (original.get("headers") or original.get("env")):
        raise _error("Change the address or transport of an authenticated connection in MCP settings.")
    updated = {**original, **fields}
    if fields.get("enabled") is True:
        location = "command" if updated.get("transport") == "stdio" else "endpoint"
        if not str(updated.get(location) or "").strip():
            raise _error("Complete the MCP connection in Settings before enabling it.")
    return updated


def _list(start):
    end = start + PAGE_SIZE
    entries = [(index, entry) for index, entry in enumerate(_extensions(preferences_tools.read_settings()))
               if isinstance(entry, dict)]
    names = Counter(_name_key(entry) for _, entry in entries)
    connections = []
    for index, entry in entries[start:end]:
        summary = _summary(entry)
        if names[_name_key(entry)] > 1:
            summary["ref"] = _reference(index, entry)
        connections.append(summary)
    return {"ok": True, "connections": connections, "nextOffset": end if end < len(entries) else None}


def execute(args):
    request = McpRequest.model_validate(args).model_dump(exclude_none=True)
    action = request["action"]
    allowed = {
        "list": {"offset"},
        "add": {"name", "endpoint", "transport", "enabled"},
        "update": {"name", "newName", "endpoint", "transport", "enabled", "ref"},
        "remove": {"name", "ref"},
    }[action]
    required = {"name", "endpoint"} if action == "add" else {"name"} if action != "list" else set()
    if request.keys() - {"action", *allowed} or not required <= request.keys():
        raise _error("Supply the fields required by the selected MCP action.")
    if action == "list":
        return _list(request.get("offset", 0))
    return preferences_tools.apply_settings(_editor(request), change="extensions")
