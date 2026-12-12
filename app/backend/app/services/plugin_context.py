"""Validation of per-turn channel facts supplied by a reviewed plugin."""

import re


def validate_plugin_context(context, source):
    if (
        source != "qq"
        or not isinstance(context, dict)
        or set(context) != {"pluginId", "source", "scope", "sections"}
        or context["source"] != source
        or context["pluginId"] != "momo-" + source
        or context["scope"] != "current_turn"
    ):
        raise ValueError("Plugin context does not match the current channel")
    sections = context["sections"]
    if not isinstance(sections, list) or not 1 <= len(sections) <= 4:
        raise ValueError("Plugin context sections are unavailable")
    total = 0
    ids = set()
    for item in sections:
        if (
            not isinstance(item, dict)
            or set(item) != {"id", "content"}
            or not isinstance(item["id"], str)
            or not re.fullmatch(r"[a-z0-9._-]{1,80}", item["id"])
            or item["id"] in ids
            or not isinstance(item["content"], str)
            or not item["content"].strip()
        ):
            raise ValueError("Invalid plugin context section")
        ids.add(item["id"])
        total += len(item["content"])
        if total > 4000:
            raise ValueError("Plugin context exceeds the turn budget")
    return sections
