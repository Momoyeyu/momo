"""Read-only bot conversations. Native routes stay in the ledger, never in the webview."""
from __future__ import annotations

from base64 import b32encode
from collections import Counter, defaultdict
import hashlib
import json
import re
from typing import get_args

from ..contracts import im
from ..core import db
from . import im_accounts, im_delivery, im_identity
from .delivery_ledger import PENDING_SQL
from .phone_history import MAX_CONVERSATIONS, PAGE_SIZE

_CHAT = re.compile(r"chat_([0-9a-f]{64})")
_STATUSES = frozenset(get_args(im.DeliveryStatus))
_SCOPE = "source=:provider AND account_id=:accountId AND self_id=:selfId AND im_event IS NOT NULL"


def accounts():
    # A changed application or a duplicate local slot cannot silently rebind a tile.
    rows = im_accounts.accounts.phone_accounts()
    counts = Counter(row["accountId"] for row in rows)
    return {"im-" + row["accountId"]: row for row in rows
            if row["enabled"] and row["configured"] and row["status"] != "identity_mismatch"
            and counts[row["accountId"]] == 1 and row["provider"] not in im_identity.RESERVED}


def _allowed(account, row):
    event = im_identity.stored_event(row)
    if (event and event.source == account["provider"]
            and all(getattr(event, k) == account[k] for k in ("pluginId", "accountId", "appId", "tenantId", "selfId"))
            and im_identity.permits(account, account["capabilities"], event)):
        return event
    return None


def _chat(row):
    return "chat_" + row["audience"][3:]


def _pending(account):
    # The pending index is bounded by the dispatch queue, independent of chat age.
    rows = db.query(f"SELECT * FROM inbox INDEXED BY pending_inbox WHERE {_SCOPE} AND {PENDING_SQL}", account)
    return Counter(_chat(row) for row in rows if _allowed(account, row))


def _recent(account):
    # Seek once per topic, not once per message. Restrict membership before
    # choosing the newest row: revoking one participant must not hide the rest.
    groups = account["groupAllowlist"] if account["permissions"]["groups"] else []
    return db.query(f"""
        WITH RECURSIVE topics(key) AS (
            SELECT min(audience) FROM inbox WHERE {_SCOPE}
            UNION ALL
            SELECT (SELECT min(audience) FROM inbox WHERE {_SCOPE} AND audience>topics.key)
            FROM topics WHERE key IS NOT NULL
        ), allowed(gid,member) AS MATERIALIZED (
            SELECT json_extract(g.value,'$.peerId'), m.value
            FROM json_each(:groups) g, json_each(g.value,'$.memberIds') m
        ), latest AS MATERIALIZED (
            SELECT (SELECT max(seq) FROM inbox
                    WHERE {_SCOPE} AND audience=topics.key AND json_valid(im_event)
                      AND json_extract(im_event,'$.senderType')='user' AND sender_id!=self_id
                      AND json_extract(im_event,'$.appId')=:appId
                      AND json_extract(im_event,'$.tenantId')=:tenantId
                      AND json_extract(im_event,'$.pluginId')=:pluginId
                      AND CASE json_extract(im_event,'$.conversationKind')
                        WHEN 'private' THEN sender_id=:ownerPeerId
                        WHEN 'group' THEN json_extract(im_event,'$.directMention')=1
                                         AND (peer_id,sender_id) IN allowed END
            ) AS newest
            FROM topics WHERE key IS NOT NULL
            ORDER BY newest DESC LIMIT :limit
        )
        SELECT i.* FROM latest JOIN inbox i ON i.seq=latest.newest ORDER BY i.seq DESC
    """, account | {"groups": json.dumps(groups), "limit": MAX_CONVERSATIONS})


def _page(account, peer, before):
    match = _CHAT.fullmatch(peer or "")
    if not match:
        return []
    scope = account | {"audience": "im:" + match[1], "limit": PAGE_SIZE + 1}
    if before is not None:
        if type(before) is not int or not 0 < before < 2**63:
            return []
        # A cursor belongs to the last visible row of this exact conversation.
        # Also protects old clients that do not send the policy revision.
        anchors = db.query(f"""
            SELECT * FROM inbox WHERE seq=:cursor AND audience=:audience AND {_SCOPE}
        """, scope | {"cursor": before})
        if not anchors or not _allowed(account, anchors[0]):
            return []
    cursor = before if before is not None else 2**63 - 1
    rows = []
    while cursor > 0:
        batch = db.query(f"""
            SELECT * FROM inbox WHERE {_SCOPE} AND audience=:audience AND seq<:cursor
            ORDER BY seq DESC LIMIT :limit
        """, scope | {"cursor": cursor})
        for row in batch:
            if event := _allowed(account, row):
                rows.append((row, event))
                if len(rows) > PAGE_SIZE:
                    return rows
        if len(batch) < scope["limit"]:
            break
        cursor = batch[-1]["seq"]
    return rows


def _replies(turns):
    """Read only this page's operations. A run ID alone never proves a delivery route."""
    replies = defaultdict(list)
    if not turns:
        return replies
    rows = db.query("""
        SELECT r.key AS incoming, o.* FROM json_each(?) r
        CROSS JOIN outbox o INDEXED BY outbox_run ON o.run_id=r.value
        WHERE json_extract(o.payload,'$.method')='channels.send'
          AND json_extract(o.payload,'$.deliveryId') IS NOT NULL
        ORDER BY o.at, json_extract(o.payload,'$.segment.index'), o.rowid
    """, (json.dumps({key: row["run_id"] for key, (row, _) in turns.items()}),))
    for row in rows:
        run = row["run_id"]
        payload = json.loads(row["payload"])
        receipt = json.loads(row["receipt"] or "{}")
        if not isinstance(receipt, dict):
            continue
        key = row["incoming"]
        event = turns[key][1]
        if not im_identity.matches_route(payload, event):
            continue
        status = row["status"]
        if status in {"executing", "started"}:
            status = "pending"
        if status not in _STATUSES:
            continue
        segment = payload.get("segment")
        if not isinstance(segment, dict) or not isinstance(segment.get("text"), str):
            continue
        index = segment.get("index")
        if (type(index) is not int or index < 0 or segment.get("id") != f"out:{run}:{index}"
                or payload["deliveryId"] != segment["id"]):
            continue
        if status == "accepted" and (segment.get("presented") is not True or receipt.get("status") != "accepted"
                                     or not im_delivery.validated(row, payload, receipt)):
            continue
        code = "OUTCOME_UNKNOWN" if status == "unknown" else receipt.get("code")
        # Bubble identity follows the draft. The operator-facing record uses
        # the actual command id so a retried delivery cannot replace its key.
        bubble = {
            "id": segment["id"], "text": segment["text"], "at": row["at"], "speaker": "momo",
            "direction": "out", "status": status,
            **({"code": code} if isinstance(code, str) and code in im_accounts.CODES else {}),
        }
        replies[key].append((bubble, {"id": row["command_id"], "status": status, "action": "reply"}))
    return replies


def _name(event, value, fallback):
    if value and value not in {event.peerId, event.senderId, event.selfId, event.appId,
                               event.tenantId, event.channelId, event.externalMessageId, event.threadId}:
        return value
    return im_identity.hint(fallback)


def _conversation_name(account, event):
    if event.conversationKind == "private":
        return _name(event, event.senderName or event.peerName, event.senderId)
    for group in account["groupAllowlist"]:
        if group["peerId"] == event.peerId and group.get("label"):
            return _name(event, group["label"], event.peerId)
    return _name(event, event.peerName, event.peerId)


def _incoming(row, event):
    speaker = hashlib.sha256((row["audience"] + ":" + event.senderId).encode()).hexdigest()[:24]
    status = "unsupported" if event.contentType != "text" else "received"
    if row["status"] in {"interrupted", "unsupported"}:
        status = row["status"]
    return {
        "id": row["id"], "direction": "in", "speaker": "participant_" + speaker,
        "speakerName": _name(event, event.senderName, event.senderId), "status": status,
        "at": row["at"], "text": event.text,
        **({"contentType": event.contentType} if event.contentType != "text" else {}),
    }


def _topics(latest):
    # The audience digest is stable across reconnects and contains no readable
    # platform id. Extend short labels only when two visible topics collide.
    tokens = {row["id"]: b32encode(bytes.fromhex(row["audience"][3:])).decode("ascii").rstrip("=")
              for row, event in latest if event.threadId}
    counts = Counter(token[:6] for token in tokens.values())
    labels = {}
    for key, token in tokens.items():
        width = 6
        if counts[token[:6]] > 1:
            while width < len(token) and any(
                    other != key and text.startswith(token[:width]) for other, text in tokens.items()):
                width += 1
        labels[key] = "••" + token[:width]
    return labels


def _view(account, pending, peer, before):
    latest = [(row, event) for row in _recent(account) if (event := _allowed(account, row))]
    page = _page(account, peer, before)
    more = len(page) > PAGE_SIZE
    page = page[:PAGE_SIZE]
    replies = _replies({row["id"]: (row, event) for row, event in latest + page})
    conversations = []
    topics = _topics(latest)
    for row, event in latest:
        key = _chat(row)
        sent = replies[row["id"]]
        preview = next((reply["text"] for reply, _ in reversed(sent) if reply["status"] == "accepted"),
                       event.text)
        conversations.append({
            "id": key, "name": _conversation_name(account, event), "kind": event.conversationKind,
            "preview": preview[:120], "pending": pending[key],
            **({"topic": topics[row["id"]]} if event.threadId else {}),
            **({"previewContentType": event.contentType} if not preview and event.contentType != "text" else {}),
        })
    messages = []
    operations = []
    for row, event in reversed(page):
        messages.append(_incoming(row, event))
        for reply, operation in replies[row["id"]]:
            messages.append(reply)
            operations.append(operation)
    return {
        "accountKey": account["accountId"], "policyRevision": account["policyRevision"], "conversations": conversations,
        "messages": messages, "operations": operations[::-1], "hasMore": more,
        "nextBefore": page[-1][0]["seq"] if more else None,
        **({"conversationName": _conversation_name(account, page[0][1])} if page else {}),
    }


def read(registry, app, peer, before, policy_revision):
    tiles, selected = [], None
    for key, account in registry.items():
        pending = _pending(account)
        tiles.append({
            "id": key, "accountId": account["accountId"], "provider": account["provider"],
            "name": account["name"], "enabled": True, "status": account["status"], "pending": sum(pending.values()),
            "policyRevision": account["policyRevision"],
            **{k: account[k] for k in ("slotNumber", "accountLabel") if k in account},
        })
        if key == app:
            if policy_revision is not None and policy_revision != account["policyRevision"]:
                selected = {"accountKey": account["accountId"], "policyRevision": account["policyRevision"],
                            "conversations": [], "messages": [], "operations": [], "hasMore": False, "nextBefore": None}
            else:
                selected = _view(account, pending, peer, before)
    return tiles, selected


def activity(registry, hint):
    """Replace a host hint with an opaque local address, rechecking a lingering activity."""
    account = registry.get("im-" + (hint.get("accountId") or ""))
    if not account or hint.get("source") != account["provider"] or account["status"] != "connected":
        return None
    rows = db.query(f"SELECT * FROM inbox WHERE {_SCOPE} AND run_id=:run LIMIT 1",
                    account | {"run": hint.get("runId")})
    if not rows or rows[0]["policy_revision"] != str(account["policyRevision"]) or not _allowed(account, rows[0]):
        return None
    return {"source": account["provider"], "accountId": account["accountId"], "peerId": _chat(rows[0]),
            **{k: hint[k] for k in ("runId", "eventId", "phase") if k in hint}}
