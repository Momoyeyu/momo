"""Fit only the current QQ envelope. The inbox remains the source of truth."""

from __future__ import annotations

import json

from .context_policy import estimate
from .qq_context import encode


def _cost(payload):
    # The JSON envelope travels as a string in another JSON document.
    return len(encode(encode(payload)).encode()) - 2


def _prefix(text, limit):
    """Longest complete Unicode prefix that fits, including JSON escaping."""
    lo, hi = 0, min(len(text), limit)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if _cost(text[:mid]) <= limit:
            lo = mid
        else:
            hi = mid - 1
    return text[:lo]


def _shorten(value, limit):
    parts = value.get("parts", [])
    body = value.get("body", "")
    # Reserve the visible source and a stable way back to native history.
    brief = {k: v for k, v in value.items() if k not in {"body", "parts", "attachments", "forwarded"}}
    brief["body"] = ""
    brief["parts"] = [{"type": "truncated", "contentStatus": "unavailable"}]
    brief["readMore"] = "Use qq_read message with this messageId for original parts. Do not assume missing content."
    if _cost(brief) > limit // 2:
        brief["source"] = {k: v for k, v in brief["source"].items() if k != "groupName"}
        brief["sender"] = {k: v for k, v in brief["sender"].items() if k in {"qqId", "identity"}}

    # The trusted current turn keeps the original reference, even when the
    # first quoted row itself is larger than the initial request.
    if "forwarded" in value:
        page = value["forwarded"]
        brief["forwarded"] = {k: v for k, v in page.items() if k != "items"}
        if page.get("items"):
            brief["forwarded"].update(items=[], nextOffset=0)

    remaining = limit - _cost(brief) - 48
    reserve_body = min(remaining // 2, 1536)
    for part in parts:
        if part["type"] == "truncated":
            break
        ref = {k: v for k, v in part.items() if k in {
            "type", "nativeType", "partIndex", "elementId", "messageId", "faceId", "qqId", "contentStatus",
        }}
        size = _cost(ref) + 1
        if size > remaining - reserve_body or len(brief["parts"]) > 16:
            break
        brief["parts"].insert(-1, ref)
        remaining -= size
    for attachment in value.get("attachments", []):
        ref = {k: v for k, v in attachment.items() if k in {"messageId", "elementId", "kind"}}
        size = _cost(ref) + 1
        if size > remaining - reserve_body:
            break
        brief.setdefault("attachments", []).append(ref)
        remaining -= size
    if "forwarded" in brief and value["forwarded"].get("items"):
        page = brief["forwarded"]
        for index, item in enumerate(value["forwarded"]["items"]):
            size = _cost(item) + 1
            if size > remaining - reserve_body:
                page["nextOffset"] = index
                if index == 0:
                    # Keep a useful excerpt even if a single line is huge.
                    # The caller must re-read this row to get the remainder.
                    first = {"name": item["name"][:40], "text": "", "truncated": True}
                    first["text"] = _prefix(item["text"], remaining - reserve_body - _cost(first))
                    if first["text"]:
                        page["items"].append(first)
                break
            page["items"].append(item)
            remaining -= size
        else:
            brief["forwarded"] = value["forwarded"]
    brief["body"] = _prefix(body, limit - _cost(brief) - 32)
    if len(brief["body"]) < len(body):
        brief["bodyTruncated"] = True
    return encode(brief)


def fit_current(messages, tools, safe, *, reading_forward=False):
    """Respect real catalog cost; image resizing stays with vision.fit_history."""
    if not messages or messages[-1]["role"] != "user":
        return
    content = messages[-1]["content"]
    mixed = isinstance(content, list)
    if mixed and (not content or content[0].get("type") != "text"):
        return
    raw = content[0]["text"] if mixed else content
    if not isinstance(raw, str) or not raw.startswith('{"source":'):
        return
    # Forwarded rows are not historical messages. A continuation needs
    # space for both the pinned outer envelope and Pi's next result page.
    reserve = 6144 if reading_forward else 0
    if estimate(messages, tools) <= safe - reserve:
        return
    # Keep room for the first frame at minimum size and a short follow-up.
    # Reducing image resolution alone may suffice, even for a large photo.
    from .vision import QQ_IMAGE_NOTE_BUDGET, image_cost

    base = [{**content[0], "text": ""}] if mixed else ""
    if mixed:
        for part in content[1:]:
            base.append({**part, "vision_tokens": image_cost(512, 512) + QQ_IMAGE_NOTE_BUDGET}
                        if part["type"] == "image_url" else part)
    available = safe - estimate([*messages[:-1], {"role": "user", "content": base}], tools)
    if mixed:
        photos = sum(part["type"] == "image_url" for part in base)
        available += max(0, photos - 1) * (image_cost(512, 512) - 128)
    if available - reserve >= len(encode(raw).encode()) - 2:
        return
    value = json.loads(raw)
    if value["source"].get("channel") != "qq":
        return
    headroom = min(reserve, max(0, available - 3072)) if reading_forward else min(2048, max(0, available // 3))
    limited = _shorten(value, available - headroom)
    if mixed:
        content[0] = {**content[0], "text": limited}
    else:
        messages[-1] = {**messages[-1], "content": limited}
