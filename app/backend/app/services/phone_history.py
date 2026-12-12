"""Bounded reads of the QQ ledger for the phone. Never load attachment bodies."""

from dataclasses import dataclass, field
import json

from ..core import db
from . import message_display, qq_names
from .delivery_ledger import PENDING_SQL

PAGE_SIZE = 30
MAX_CONVERSATIONS = 100


@dataclass
class PhoneHistory:
    page: list = field(default_factory=list)
    next_before: int | None = None
    conversations: list = field(default_factory=list)
    details: dict = field(default_factory=dict)
    replies: dict = field(default_factory=dict)
    outgoing: list = field(default_factory=list)
    operations: list = field(default_factory=list)
    pending: int = 0

    def missing_names(self, names, peer):
        listed = [item["id"] for item in self.conversations]
        if peer:
            listed.append(peer)
        missing = [(key, "") for key in listed if not qq_names.conversation_name(key, names, self.details.get(key))]
        for row in self.page:
            sender = row["sender_id"] or row["peer_id"]
            if not qq_names.private_name(sender, names.get(sender), row["metadata"]):
                missing.append((row["peer_id"], sender))
        return missing


def replies_for_runs(account, identity, peers):
    """Read both reply formats in one snapshot, preferring delivered segments per run."""
    if not peers:
        return {}
    rows = db.query("""
        WITH requested AS (SELECT key AS run_id, value AS peer FROM json_each(?)),
        segments AS MATERIALIZED (
            SELECT o.run_id, json_extract(o.payload,'$.segment.id') AS id,
                   json_extract(o.payload,'$.segment.text') AS text, o.at,
                   json_extract(o.payload,'$.segment.index') AS ordinal
            FROM requested r JOIN outbox o INDEXED BY outbox_run ON o.run_id=r.run_id
            WHERE o.status IN ('completed','delivered')
              AND json_extract(o.payload,'$.segment.presented')=1
              AND json_extract(o.payload,'$.accountId')=?
              AND json_extract(o.payload,'$.selfId')=?
              AND json_extract(o.payload,'$.peerId')=r.peer
        )
        SELECT * FROM segments
        UNION ALL
        SELECT m.run_id, NULL, COALESCE(NULLIF(m.display_text,''),m.text), m.at, m.seq
        FROM requested r JOIN messages m ON m.run_id=r.run_id
        WHERE m.role='assistant' AND m.visible=1
          AND m.run_id NOT IN (SELECT run_id FROM segments)
        ORDER BY run_id, ordinal
    """, (json.dumps(peers), account, identity))
    replies = {}
    for row in rows:
        run_id = row["run_id"]
        items = replies.setdefault(run_id, [])
        if row["id"] is None and items:
            items[0]["text"] += row["text"]
            items[0]["at"] = row["at"]
        else:
            items.append({"id": row["id"] or "out:" + run_id, "text": row["text"], "at": row["at"]})
    return replies


def _recent(account, identity):
    return db.query("""
        WITH latest AS (
            SELECT peer_id, MAX(seq) AS newest FROM inbox
            WHERE source='qq' AND account_id=:account AND self_id=:identity
            GROUP BY peer_id ORDER BY newest DESC LIMIT :limit
        )
        SELECT i.peer_id,i.text,i.display_text,i.attachments,i.qq_metadata,i.at
        FROM latest l JOIN inbox i ON i.seq=l.newest
        ORDER BY l.newest DESC
    """, {"account": account, "identity": identity, "limit": MAX_CONVERSATIONS})


def _latest_replies(account, identity, latest):
    # A group can have no replies. Bound the newest-first pass, then look
    # up unresolved peers through their own inbox instead of scanning chat.
    if not latest:
        return {}
    rows = db.query("""
        WITH recent AS MATERIALIZED (
            SELECT run_id, seq FROM messages WHERE role='assistant' AND visible=1
            ORDER BY seq DESC LIMIT ?
        )
        SELECT i.peer_id, r.run_id, MAX(r.seq) FROM recent r
        CROSS JOIN inbox i INDEXED BY qq_inbox_lookup ON i.run_id=r.run_id
        WHERE i.source='qq' AND i.account_id=? AND i.self_id=? GROUP BY i.peer_id
    """, (MAX_CONVERSATIONS * 2, account, identity))
    requested = {row["peer_id"] for row in latest}
    runs = {peer: run_id for peer, run_id, _ in rows if peer in requested}
    missing = list(requested.difference(runs))
    if missing:
        # SQLite returns the run_id from the same row as the sole MAX(seq).
        rows = db.query("""
            SELECT i.peer_id, m.run_id, MAX(m.seq) FROM inbox i INDEXED BY qq_contact_messages
            CROSS JOIN messages m INDEXED BY messages_run ON m.run_id=i.run_id
            WHERE i.source='qq' AND i.account_id=? AND i.self_id=?
              AND i.peer_id IN (SELECT value FROM json_each(?))
              AND m.role='assistant' AND m.visible=1 GROUP BY i.peer_id
        """, (account, identity, json.dumps(missing)))
        runs.update({peer: run_id for peer, run_id, _ in rows})
    return runs


def _outgoing(history, conversations, account, identity, peer, before):
    for row in db.query("""
        SELECT command_id,payload,at FROM outbox
        WHERE status IN ('completed','delivered') ORDER BY at DESC LIMIT 100
    """):
        payload = json.loads(row["payload"])
        key, text = payload.get("peerId"), payload.get("displayText")
        if not key or not text or (payload.get("accountId"), payload.get("selfId")) != (account, identity):
            continue
        existing = conversations.get(key)
        if not existing or row["at"] >= existing["_at"]:
            conversations[key] = {"id": key, "pending": existing["pending"] if existing else 0,
                                  "preview": text[:120], "_at": row["at"]}
        if key == peer and before is None:
            history.outgoing.append({"id": row["command_id"], "text": text, "direction": "out",
                                     "speaker": "momo", "status": "delivered", "at": row["at"]})


def _operations(account, identity, peer):
    for row in db.query("SELECT command_id,run_id,status,payload FROM outbox ORDER BY at DESC LIMIT 100"):
        payload = json.loads(row["payload"])
        if (payload.get("accountId"), payload.get("selfId"), payload.get("peerId")) != (account, identity, peer):
            continue
        segment = payload.get("segment")
        yield {"id": row["command_id"], "status": row["status"], "action": payload.get("action", payload.get("method", "")),
               **({"segmentId": segment["id"], "runId": row["run_id"]} if segment else {})}


def read(account, identity, peer, before):
    history = PhoneHistory()
    if not identity:
        return history
    if peer:
        rows = db.query("""
            SELECT * FROM inbox WHERE source='qq' AND account_id=? AND self_id=? AND peer_id=? AND seq<?
            ORDER BY seq DESC LIMIT ?
        """, (account, identity, peer, before if before is not None else 2**63-1, PAGE_SIZE + 1))
        history.page = [dict(row, metadata=json.loads(row["qq_metadata"])) for row in rows[:PAGE_SIZE]]
        if len(rows) > PAGE_SIZE:
            history.next_before = history.page[-1]["seq"]
        if rows:
            history.details[peer] = history.page[0]["metadata"]
        history.operations = list(_operations(account, identity, peer))[:10]

    pending = dict(db.query(f"""
        SELECT peer_id, count(*) FROM inbox
        WHERE source='qq' AND account_id=? AND self_id=? AND {PENDING_SQL} GROUP BY peer_id
    """, (account, identity)))
    history.pending = sum(pending.values())
    latest = _recent(account, identity)
    previews = _latest_replies(account, identity, latest)
    runs = {run_id: key for key, run_id in previews.items()}
    runs.update({row["run_id"]: row["peer_id"] for row in history.page})
    history.replies = replies_for_runs(account, identity, runs)
    conversations = {}
    for row in latest:
        key = row["peer_id"]
        history.details[key] = json.loads(row["qq_metadata"])
        replies = history.replies.get(previews.get(key))
        if replies and replies[-1]["at"] >= row["at"]:
            text, at = replies[-1]["text"], replies[-1]["at"]
        else:
            text, at = message_display.incoming(row), row["at"]
        conversations[key] = {"id": key, "pending": pending.get(key, 0), "preview": text[:120], "_at": at}
    _outgoing(history, conversations, account, identity, peer, before)
    history.conversations = sorted(conversations.values(), key=lambda item: item["_at"], reverse=True)[:MAX_CONVERSATIONS]
    for item in history.conversations:
        item.pop("_at")
        item["kind"] = "group" if item["id"].startswith("group:") else "private"
    return history
