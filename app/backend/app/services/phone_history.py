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
    next_outgoing: str | None = None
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
    # Skip from one peer to the next in qq_contact_messages. A group-by MAX
    # visits every message, even when they all belong to the same conversation.
    return db.query("""
        WITH RECURSIVE contacts(peer) AS (
            SELECT min(peer_id) FROM inbox
            WHERE source='qq' AND account_id=:account AND self_id=:identity
            UNION ALL
            SELECT (SELECT min(peer_id) FROM inbox
                    WHERE source='qq' AND account_id=:account AND self_id=:identity AND peer_id>contacts.peer)
            FROM contacts WHERE peer IS NOT NULL
        ), latest AS MATERIALIZED (
            SELECT (SELECT max(seq) FROM inbox
                    WHERE source='qq' AND account_id=:account AND self_id=:identity AND peer_id=contacts.peer) AS newest
            FROM contacts WHERE peer IS NOT NULL ORDER BY newest DESC LIMIT :limit
        )
        SELECT i.peer_id,i.text,i.display_text,i.attachments,i.qq_metadata,i.at
        FROM latest l JOIN inbox i ON i.seq=l.newest ORDER BY l.newest DESC
    """, {"account": account, "identity": identity, "limit": MAX_CONVERSATIONS})


def _latest_replies(account, identity, latest):
    if not latest:
        return {}
    rows = db.query("""
        SELECT value AS peer, (
            SELECT run_id FROM inbox
            WHERE source='qq' AND account_id=? AND self_id=? AND peer_id=value
              AND qq_reply_seq IS NOT NULL ORDER BY qq_reply_seq DESC LIMIT 1
        ) AS run FROM json_each(?)
    """, (account, identity, json.dumps([row["peer_id"] for row in latest])))
    return {peer: run for peer, run in rows if run is not None}


def _outgoing_previews(history, conversations, account, identity):
    # A busy group must not evict the last private send or its receipt. Skip
    # between peers in the partial index and read only their most recent text.
    scope = {"account": account, "identity": identity, "limit": MAX_CONVERSATIONS}
    for row in db.query("""
        WITH RECURSIVE contacts(peer) AS (
            SELECT min(json_extract(payload,'$.peerId')) FROM outbox
            WHERE status IN ('completed','delivered') AND json_extract(payload,'$.displayText')!=''
              AND json_extract(payload,'$.accountId')=:account AND json_extract(payload,'$.selfId')=:identity
            UNION ALL
            SELECT (SELECT min(json_extract(payload,'$.peerId')) FROM outbox
                    WHERE status IN ('completed','delivered') AND json_extract(payload,'$.displayText')!=''
                      AND json_extract(payload,'$.accountId')=:account AND json_extract(payload,'$.selfId')=:identity
                      AND json_extract(payload,'$.peerId')>contacts.peer)
            FROM contacts WHERE peer IS NOT NULL
        )
        SELECT peer, substr(json_extract(payload,'$.displayText'),1,120) AS preview,
               json_extract(payload,'$.displayParts') AS parts, at
        FROM contacts JOIN outbox o ON o.rowid=(
            SELECT rowid FROM outbox WHERE status IN ('completed','delivered')
              AND json_extract(payload,'$.displayText')!='' AND json_extract(payload,'$.accountId')=:account
              AND json_extract(payload,'$.selfId')=:identity AND json_extract(payload,'$.peerId')=contacts.peer
            ORDER BY at DESC, rowid DESC LIMIT 1
        )
        ORDER BY at DESC LIMIT :limit
    """, scope):
        key = row["peer"]
        existing = conversations.get(key)
        if not existing or row["at"] >= existing["_at"]:
            conversations[key] = {"id": key, "pending": existing["pending"] if existing else 0,
                                  "preview": row["preview"], "_at": row["at"],
                                  **message_display.preview(json.loads(row["parts"]) if row["parts"] else None)}


def _sent_page(account, identity, peer, before_send):
    # A send has no inbox sequence. Resume at the first unseen command, using
    # its scoped timestamp and insertion order when two sends share a clock tick.
    scope = {"account": account, "identity": identity, "peer": peer, "limit": PAGE_SIZE + 1}
    matches = """
        status IN ('completed','delivered') AND json_extract(payload,'$.displayText')!=''
        AND json_extract(payload,'$.accountId')=:account AND json_extract(payload,'$.selfId')=:identity
        AND json_extract(payload,'$.peerId')=:peer
    """
    select = f"""
        SELECT command_id, at, json_extract(payload,'$.displayText') AS body,
               json_extract(payload,'$.displayParts') AS parts
        FROM outbox WHERE {matches}
    """
    same_time = []
    if before_send is not None:
        anchor = db.query(f"SELECT at, rowid FROM outbox WHERE command_id=:id AND {matches}",
                          {**scope, "id": before_send})
        if not anchor:
            return []
        scope.update(anchor[0])
        # Two index seeks avoid scanning a long run of equal timestamps.
        same_time = db.query(select + " AND at=:at AND rowid<=:rowid ORDER BY rowid DESC LIMIT :limit", scope)
        scope["limit"] -= len(same_time)
        if not scope["limit"]:
            return same_time
        select += " AND at<:at"
    return same_time + db.query(select + " ORDER BY at DESC, rowid DESC LIMIT :limit", scope)


def _thread_page(history, account, identity, peer, before, before_send):
    incoming = db.query("""
        SELECT * FROM inbox WHERE source='qq' AND account_id=? AND self_id=? AND peer_id=? AND seq<?
        ORDER BY seq DESC LIMIT ?
    """, (account, identity, peer, before if before is not None else 2**63-1, PAGE_SIZE + 1))
    sent = _sent_page(account, identity, peer, before_send) if before is None or before_send else []
    # Consume a prefix of each indexed stream. Replies remain attached to
    # their incoming turn, including when a receipt was delivered later.
    received = issued = 0
    while received + issued < PAGE_SIZE and (received < len(incoming) or issued < len(sent)):
        if issued == len(sent) or (received < len(incoming) and incoming[received]["at"] > sent[issued]["at"]):
            received += 1
        else:
            issued += 1
    if received < len(incoming) or issued < len(sent):
        # Zero keeps an outgoing-only page from restarting the inbox.
        history.next_before = incoming[received]["seq"] + 1 if received < len(incoming) else 0
        history.next_outgoing = sent[issued]["command_id"] if issued < len(sent) else None
    history.page = [dict(row, metadata=json.loads(row["qq_metadata"])) for row in incoming[:received]]
    if history.page:
        history.details[peer] = history.page[0]["metadata"]
    for row in sent[:issued]:
        history.outgoing.append({"id": row["command_id"], "text": row["body"], "direction": "out",
                                 "speaker": "momo", "status": "delivered", "at": row["at"],
                                 **({"displayParts": json.loads(row["parts"])} if row["parts"] else {})})


def _operations(account, identity, peer):
    for row in db.query("""
        SELECT command_id,run_id,status,payload FROM outbox
        WHERE json_extract(payload,'$.accountId')=? AND json_extract(payload,'$.selfId')=?
          AND json_extract(payload,'$.peerId')=? AND json_extract(payload,'$.peerId') IS NOT NULL
        ORDER BY at DESC LIMIT 10
    """, (account, identity, peer)):
        payload = json.loads(row["payload"])
        segment = payload.get("segment")
        yield {"id": row["command_id"], "status": row["status"], "action": payload.get("action", payload.get("method", "")),
               **({"segmentId": segment["id"], "runId": row["run_id"]} if segment else {})}


def read(account, identity, peer, before, before_send=None):
    history = PhoneHistory()
    if not identity:
        return history
    if peer:
        _thread_page(history, account, identity, peer, before, before_send)
        history.operations = list(_operations(account, identity, peer))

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
        preview = {}
        if replies and replies[-1]["at"] >= row["at"]:
            text, at = replies[-1]["text"], replies[-1]["at"]
        else:
            text, at = message_display.incoming(row), row["at"]
            preview = message_display.preview(message_display.display_parts(history.details[key]))
        conversations[key] = {"id": key, "pending": pending.get(key, 0), "preview": text[:120], "_at": at, **preview}
    _outgoing_previews(history, conversations, account, identity)
    history.conversations = sorted(conversations.values(), key=lambda item: item["_at"], reverse=True)[:MAX_CONVERSATIONS]
    for item in history.conversations:
        item.pop("_at")
        item["kind"] = "group" if item["id"].startswith("group:") else "private"
    return history
