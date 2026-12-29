"""Durable inbox/outbox state for dispatch, recovery and visible delivery receipts."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import sqlite3
import uuid

from ..core import db
from . import im_delivery, im_identity, message_display, phone_events, qq_history_index

PENDING_STATUSES = ("queued", "processing", "held_inactive", "held_focus", "held_paused", "held_interrupt",
                    "held_restart", "held_unknown")
# The predicate must match the partial index, including the order of its constants.
PENDING_SQL = f"status IN {PENDING_STATUSES}"


@dataclass(frozen=True)
class AppliedReceipt:
    """Original command context for effects that run only after commit."""
    previous_status: str
    payload: dict


@db.once_per_connection
def ensure_schema() -> None:
    with db.tx() as c:
        c.execute("""CREATE TABLE IF NOT EXISTS inbox (
            seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
            source TEXT NOT NULL, account_id TEXT NOT NULL, external_id TEXT NOT NULL,
            text TEXT NOT NULL, status TEXT NOT NULL, run_id TEXT NOT NULL,
            at TEXT NOT NULL, UNIQUE(source,account_id,external_id))""")
        additions = {
            "peer_id": "TEXT NOT NULL DEFAULT ''",
            "sender_id": "TEXT NOT NULL DEFAULT ''",
            "self_id": "TEXT NOT NULL DEFAULT ''",
            "audience": "TEXT NOT NULL DEFAULT 'owner'",
            "policy_revision": "TEXT NOT NULL DEFAULT ''",
            "raw_external_id": "TEXT NOT NULL DEFAULT ''",
            "retry_of": "TEXT NOT NULL DEFAULT ''",
            "attachments": "TEXT NOT NULL DEFAULT '[]'",
            "display_text": "TEXT",
            "qq_metadata": "TEXT NOT NULL DEFAULT '{}'",
            "group_relevant": "INTEGER NOT NULL DEFAULT 0",
            "failure_code": "TEXT",
            "im_event": "TEXT",
        }
        columns = {r["name"] for r in c.execute("PRAGMA table_info(inbox)")}
        for name, declaration in additions.items():
            if name not in columns:
                c.execute(f"ALTER TABLE inbox ADD COLUMN {name} {declaration}")
        c.execute("""CREATE TABLE IF NOT EXISTS outbox (
            command_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, epoch INTEGER NOT NULL,
            status TEXT NOT NULL, payload TEXT NOT NULL, receipt TEXT, at TEXT NOT NULL)""")
        c.execute("CREATE INDEX IF NOT EXISTS outbox_run ON outbox(run_id)")
        c.execute("""CREATE INDEX IF NOT EXISTS qq_contact_messages
            ON inbox(account_id,self_id,peer_id,seq) WHERE source='qq'""")
        c.execute("CREATE INDEX IF NOT EXISTS qq_inbox_retry ON inbox(source,retry_of) WHERE source='qq' AND retry_of!=''")
        qq_history_index.install(c)
        c.execute("""CREATE INDEX IF NOT EXISTS im_conversations
            ON inbox(source,account_id,self_id,audience,seq) WHERE im_event IS NOT NULL""")
        c.execute("""CREATE INDEX IF NOT EXISTS im_operations ON outbox(
            json_extract(payload,'$.source'),json_extract(payload,'$.accountId'),at DESC)
            WHERE json_extract(payload,'$.deliveryId') IS NOT NULL""")
        old = c.execute("SELECT sql FROM sqlite_master WHERE name='pending_inbox'").fetchone()
        if old and PENDING_SQL not in old[0]:
            c.execute("DROP INDEX pending_inbox")
        c.execute(f"CREATE INDEX IF NOT EXISTS pending_inbox ON inbox(account_id,self_id,peer_id,seq) WHERE {PENDING_SQL}")
        c.execute("CREATE INDEX IF NOT EXISTS queued_inbox ON inbox(seq) WHERE status='queued'")
        c.execute("CREATE INDEX IF NOT EXISTS recent_outbox ON outbox(at DESC)")
        c.execute("CREATE INDEX IF NOT EXISTS delivered_outbox ON outbox(at DESC) WHERE status IN ('completed','delivered')")
        c.execute("""CREATE INDEX IF NOT EXISTS qq_group_sent_scope ON outbox(
            json_extract(payload,'$.accountId'),json_extract(payload,'$.selfId'),json_extract(payload,'$.peerId'),at DESC
        ) WHERE status IN ('completed','delivered')""")
        c.execute("""CREATE INDEX IF NOT EXISTS qq_observed_scope
            ON inbox(account_id,self_id,peer_id,seq) WHERE status='observed'""")
        c.execute("""CREATE INDEX IF NOT EXISTS qq_outgoing_message
            ON outbox(json_extract(receipt,'$.externalMessageId')) WHERE status IN ('completed','delivered')""")
        c.execute("""CREATE INDEX IF NOT EXISTS qq_outgoing_sequence
            ON outbox(json_extract(receipt,'$.externalMessageSequence')) WHERE status IN ('completed','delivered')""")
        c.execute("CREATE TABLE IF NOT EXISTS command_receipts(id INTEGER PRIMARY KEY AUTOINCREMENT,command_id TEXT NOT NULL,receipt TEXT NOT NULL,at TEXT NOT NULL)")
        c.execute("CREATE INDEX IF NOT EXISTS qq_receipts_command ON command_receipts(command_id)")


def recover_after_restart() -> None:
    with db.tx() as c:
        # Unclaimed accepted work survives a process restart. In-flight
        # inference does not replay its potentially dispatched side effect.
        c.execute("UPDATE inbox SET status='interrupted' WHERE status='processing'")
        c.execute(f"UPDATE inbox SET status='held_restart' WHERE im_event IS NOT NULL AND {PENDING_SQL}")
        c.execute("UPDATE inbox SET status='held_inactive' WHERE status IN ('queued','held_focus','held_interrupt','held_paused') AND source!='meeting'")
        c.execute("UPDATE inbox SET status='interrupted' WHERE source='meeting' AND status='queued'")
        c.execute("""UPDATE outbox SET status='unknown' WHERE status IN ('pending','executing')
                     OR status='started' AND json_extract(payload,'$.deliveryId') IS NOT NULL""")


def retire_after_restore() -> None:
    """Retire work from the replaced profile without resubmitting an external command."""
    with db.tx() as c:
        c.execute(f"UPDATE inbox SET status='interrupted' WHERE {PENDING_SQL}")
        c.execute("UPDATE outbox SET status='unknown' WHERE status IN ('pending','executing')")


def suspend_im(binding):
    """A stopped adapter drops its reply handles. Keep only unstarted work restorable."""
    ensure_schema()
    with db.tx() as conn:
        conn.execute(f"""UPDATE inbox SET status='held_restart'
                       WHERE im_event IS NOT NULL AND source=? AND account_id=? AND policy_revision=?
                         AND json_extract(im_event,'$.channelId')=? AND {PENDING_SQL}
                         AND status NOT IN ('processing','held_unknown')""",
                     (binding["source"], binding["accountId"], str(binding["policyRevision"]), binding["channelId"]))


def retire_im_work(source, slot, *, before=None):
    """A superseded grant cannot consume a new grant's inbox or resume its old inference."""
    ensure_schema()
    with db.tx() as c:
        result = c.execute(f"""UPDATE inbox SET status='held_scope'
            WHERE source=? AND account_id=? AND im_event IS NOT NULL AND {PENDING_SQL}
              AND (? IS NULL OR policy_revision!=?)""", (source, slot, before, str(before)))
    if result.rowcount:
        phone_events.changed("conversation")


def _inbox_has_room(conn: sqlite3.Connection, text: str, lane=None) -> bool:
    # No external app may consume the slots required to accept QQ or local input.
    predicate = "source=? AND account_id=?" if lane else "im_event IS NULL"
    count, size = conn.execute(f"""
        SELECT COUNT(*), COALESCE(SUM(length(CAST(text AS BLOB))),0) FROM inbox
        WHERE {PENDING_SQL} AND {predicate}
    """, lane or ()).fetchone()
    return count < 128 and size + len(text.encode("utf-8")) <= 2097152


def record_incoming(source, account, external_id, text, *, status, peer_id, sender_id, self_id,
                    audience, policy_revision, attachments, display_text, qq_metadata, event=None) -> dict | None:
    """Return the original row on redelivery, or None when a new queued message cannot fit."""
    # Native message IDs are scoped to an account and peer. Keep the original ID for the adapter.
    canonical = json.dumps([self_id, peer_id, external_id], ensure_ascii=False, separators=(",", ":")) if peer_id else str(external_id)
    if event is not None:
        canonical = im_identity.message_key(event)
    key = (source, account, canonical)
    observed = status == "observed"
    with db.tx() as conn:
        duplicate = conn.execute("SELECT * FROM inbox WHERE source=? AND account_id=? AND external_id=?", key).fetchone()
        if duplicate:
            return dict(duplicate) | {"acceptedNew": False}
        if status in PENDING_STATUSES and not _inbox_has_room(conn, str(text), key[:2] if event else None):
            return None
        if source == "qq" and isinstance(display_text, dict):
            display_text, qq_metadata = message_display.unpack(display_text, qq_metadata)
        row = conn.execute("""
            INSERT INTO inbox(id,source,account_id,external_id,text,status,run_id,at,peer_id,
                sender_id,self_id,audience,policy_revision,raw_external_id,attachments,display_text,qq_metadata,im_event)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *
        """, (uuid.uuid4().hex, *key, text, status, uuid.uuid4().hex, db.now_iso(),
              peer_id, sender_id, self_id, audience, str(policy_revision), str(external_id),
              json.dumps(attachments or []), display_text, json.dumps(qq_metadata or {}, ensure_ascii=False),
              event.model_dump_json(exclude={"text"}, exclude_none=True) if event else None)).fetchone()
        if observed:
            scope = (account, self_id, peer_id)
            conn.execute("""
                DELETE FROM inbox WHERE source='qq' AND status='observed'
                AND account_id=? AND self_id=? AND peer_id=? AND seq NOT IN (
                    SELECT seq FROM inbox WHERE source='qq' AND status='observed'
                    AND account_id=? AND self_id=? AND peer_id=? ORDER BY seq DESC LIMIT 100
                )
            """, (*scope, *scope))
    if source == "qq" or event:
        phone_events.changed("message")
    return dict(row) | {"acceptedNew": True}


def local_run(client_id: str, message_id: str) -> str | None:
    """Map one admitted chat request to its run. Never consult a QQ row."""
    rows = db.query(
        "SELECT run_id FROM inbox WHERE source='meeting' AND account_id=? AND external_id=?",
        (client_id, message_id),
    )
    return rows[0]['run_id'] if rows else None


def queue_observed_if_room(inbox_id: str, text: str) -> bool:
    """Return False at capacity. An already retired observation is left untouched."""
    with db.tx() as conn:
        if not _inbox_has_room(conn, text):
            return False
        changed = conn.execute("UPDATE inbox SET status='queued',group_relevant=1 WHERE id=? AND status='observed'", (inbox_id,))
    if changed.rowcount:
        phone_events.changed("conversation")
    return True


def set_inbox_status(inbox_id: str, status: str, failure_code: str | None) -> None:
    with db.tx() as conn:
        if status == "unknown":
            source = conn.execute("SELECT run_id FROM inbox WHERE id=? AND im_event IS NOT NULL", (inbox_id,)).fetchone()
            if source:
                status = im_delivery.final_status(conn, source["run_id"], status)
        row = conn.execute("""UPDATE inbox SET status=?,failure_code=? WHERE id=?
                              AND (status IS NOT ? OR failure_code IS NOT ?) RETURNING source""",
                           (status, failure_code, inbox_id, status, failure_code)).fetchone()
    if row and row["source"] not in {"meeting", "virtual"}:
        phone_events.changed("conversation")


def other_local_pending(run_id: str | None) -> bool:
    """A newer request may be accepted before its stream acquires a ticket."""
    return bool(db.query("""SELECT 1 FROM inbox
        WHERE source='meeting' AND status='queued' AND run_id IS NOT ? LIMIT 1""", (run_id,)))


def next_queued() -> sqlite3.Row | None:
    rows = db.query("SELECT * FROM inbox WHERE status='queued' ORDER BY seq LIMIT 1")
    return rows[0] if rows else None


def incoming_for_run(run_id: str) -> sqlite3.Row | None:
    rows = db.query("SELECT * FROM inbox WHERE run_id=? ORDER BY seq DESC LIMIT 1", (run_id,))
    return rows[0] if rows else None


def update_waiting_remote(conn: sqlite3.Connection, status: str) -> bool:
    changed = conn.execute("""UPDATE inbox SET status=?
        WHERE status IN ('queued','held_inactive','held_focus','held_paused','held_interrupt')
          AND (source IN ('qq','virtual') OR im_event IS NOT NULL) AND status!=?""", (status, status))
    return changed.rowcount > 0


def requeue_unsubmitted(conn: sqlite3.Connection, item: sqlite3.Row, status: str) -> None:
    """Rebind only after the caller checked this run's commands in the same transaction."""
    prior = conn.execute("SELECT 1 FROM runs WHERE id=?", (item["run_id"],)).fetchone()
    origin = item["retry_of"] or (item["run_id"] if prior else "")
    next_run = uuid.uuid4().hex if prior else item["run_id"]
    conn.execute("UPDATE inbox SET status=?,retry_of=?,run_id=? WHERE id=?", (status, origin, next_run, item["id"]))


def unknown_commands(*, newest_first: bool = False) -> list[sqlite3.Row]:
    sql = "SELECT * FROM outbox WHERE status='unknown'"
    return db.query(sql + (" ORDER BY at DESC" if newest_first else ""))


def find_command(command_id: str) -> sqlite3.Row | None:
    rows = db.query("SELECT * FROM outbox WHERE command_id=?", (command_id,))
    return rows[0] if rows else None


def has_started_command() -> bool:
    return bool(db.query("SELECT 1 FROM outbox WHERE status='started' LIMIT 1"))


def can_requeue_qq(conn: sqlite3.Connection, run_id: str, *, require_prefetch: bool) -> bool:
    """Only settled, pre-inference reads of the incoming forward may be repeated."""
    total, reads = conn.execute("""
        SELECT count(*), count(*) FILTER (
            WHERE status IN ('completed','stopped','failed')
              AND json_extract(payload,'$.method')='channels.action'
              AND json_extract(payload,'$.pluginId')='momo-qq'
              AND json_extract(payload,'$.action')='history.list'
              AND json_type(payload,'$.forwardPrefetch')='true'
        ) FROM outbox WHERE run_id=?
    """, (run_id,)).fetchone()
    return total == reads and (reads > 0 or not require_prefetch)


def _attachment_label(media):
    """Only the public filename can accompany an attachment label in history."""
    if str(media.get("mime", "")).startswith("image/"):
        return {"type": "image"}
    name = media.get("name")
    if isinstance(name, str) and 0 < len(name) <= 160 and not any(c in "/\\" or ord(c) < 32 for c in name):
        return {"type": "file", "detail": name}
    return {"type": "attachment"}


def _command_payload(method: str, params: dict) -> dict:
    fields = ("pluginId", "accountId", "peerId", "policyRevision", "action", "selfId")
    payload = {"method": method, **{key: params[key] for key in fields if key in params}}
    if method == "channels.send" and "route" in params:
        payload.update(params["route"], deliveryId=params["deliveryId"])
    action = None
    if method == "channels.action":
        action = params["action"]
        payload["proactive"] = action in {"private.send", "group.send"} or (
            action in {"media.send", "message.send"} and params.get("localOwner") is True
        )
        arguments = params.get("authorizationArguments", {})
        payload.update({key: arguments[key] for key in ("operation", "memberId", "approve") if key in arguments})
    if "text" in params:
        payload["textHash"] = hashlib.sha256(params["text"].encode()).hexdigest()

    # Persist the phone's eventual display text, never the raw media arguments.
    if action in {"private.send", "group.send"}:
        payload["displayText"] = params.get("arguments", {}).get("text", "")
    elif action == "media.send":
        payload["displayText"] = "[QQ附件]"
        payload["displayParts"] = [_attachment_label(params.get("arguments", {}))]
    elif action == "message.send":
        labels = {
            "sticker":"[QQ表情包]", "attachment":"[QQ附件]", "voice":"[QQ语音]", "mention":"[QQ提及]",
            "quote":"[QQ引用]", "forward":"[QQ聊天记录]", "forward_single":"[QQ转发消息]", "video":"[QQ视频]",
        }
        display, parts = [], []
        resolved = params.get("arguments", {}).get("parts", [])
        for index, part in enumerate(arguments["parts"]):
            kind = part["type"]
            if kind == "text":
                display.append(part["text"])
                parts.append(part["text"])
            elif kind == "face":
                display.append(f"[QQ表情 #{part['faceId']}]")
                parts.append({"type": "face", "id": str(part["faceId"])})
            else:
                display.append(labels[kind])
                if kind == "attachment" and index < len(resolved):
                    parts.append(_attachment_label(resolved[index]))
                else:
                    parts.append({"type": kind})
        payload["displayText"] = "".join(display)
        if any(isinstance(part, dict) for part in parts):
            payload["displayParts"] = parts
    return payload


def register_command(run_id: str, command_id: str, epoch: int, method: str, params: dict,
                     *, segment: dict | None = None) -> bool:
    """Commit pending state before dispatch. Return False if this run already submitted the segment."""
    payload = _command_payload(method, params)
    if segment is not None:
        payload["segment"] = segment
    with db.tx() as conn:
        if "deliveryId" in payload and not im_delivery.ready_to_send(conn, run_id, payload):
            return False
        # This lookup precedes checkpoint.begin_turn. The same operation invoked
        # by the model later in the turn must still block automatic replay.
        if (method == "channels.action" and params.get("pluginId") == "momo-qq"
                and params.get("action") == "history.list" and params.get("replyMode") is True
                and params.get("authorizationArguments", {}).get("forwardElementId")
                and not conn.execute("SELECT 1 FROM runs WHERE id=?", (run_id,)).fetchone()):
            payload["forwardPrefetch"] = True
        if segment is not None and conn.execute(
            "SELECT 1 FROM outbox WHERE run_id=? AND json_extract(payload,'$.segment.id')=?",
            (run_id, segment["id"]),
        ).fetchone():
            return False
        conn.execute("INSERT INTO outbox(command_id,run_id,epoch,status,payload,at) VALUES(?,?,?,?,?,?)",
                     (command_id, run_id, epoch, "pending", json.dumps(payload), db.now_iso()))
    return True


def record_dispatch_error(command_id: str, status: str) -> None:
    """A transport error must not overwrite a receipt committed while the RPC was pending."""
    with db.tx() as conn:
        changed = conn.execute("""UPDATE outbox SET status=? WHERE command_id=?
                               AND status IN ('pending','executing') RETURNING payload""",
                               (status, command_id)).fetchone()
        if changed and status == "unknown":
            payload = json.loads(changed["payload"])
            if payload.get("deliveryId"):
                im_delivery.hold_following(conn, payload)


def segment_status(run_id: str, segment_id: str) -> str | None:
    rows = db.query("SELECT status FROM outbox WHERE run_id=? AND json_extract(payload,'$.segment.id')=?",
                    (run_id, segment_id))
    return rows[0]["status"] if rows else None


def segment_presented(run_id: str, command_id: str | None, segment_id: str) -> bool:
    return bool(db.query(
        """SELECT 1 FROM outbox WHERE command_id=? AND run_id=?
           AND json_extract(payload,'$.segment.id')=? AND json_extract(payload,'$.segment.presented')=1""",
        (command_id, run_id, segment_id),
    ))


def apply_receipt(receipt: dict) -> AppliedReceipt | None:
    if not isinstance(receipt, dict):
        return None
    command_id = receipt.get("commandId")
    status = receipt.get("status")
    legacy = {"unknown", "started", "stopped", "completed", "delivered", "failed", "closed_unknown"}
    if (not isinstance(command_id, str) or not command_id or not isinstance(status, str)
            or status not in legacy | {"accepted", "cancelled", "unsupported"}):
        return None

    ensure_schema()
    with db.tx() as conn:
        command = conn.execute("SELECT * FROM outbox WHERE command_id=?", (command_id,)).fetchone()
        if command is None:
            if ("deliveryId" in receipt or status not in legacy
                    or any(key in receipt for key in ("appId", "tenantId", "credential"))):
                return None
            # The current backup may predate a real dispatch. Keep the authenticated
            # host's original fact without creating a new execution permit.
            conn.execute(
                "INSERT INTO outbox VALUES(?,?,?,?,?,?,?)",
                (command_id, str(receipt.get("runId") or "unattributed"), int(receipt.get("activityEpoch") or 0),
                 "unknown", '{"origin":"recovered-receipt"}', None, db.now_iso()),
            )
            command = conn.execute("SELECT * FROM outbox WHERE command_id=?", (command_id,)).fetchone()
        if receipt.get("runId") and receipt["runId"] != command["run_id"]:
            return None
        payload = json.loads(command["payload"])
        if "deliveryId" in payload:
            if im_delivery.apply(conn, command, payload, receipt):
                return AppliedReceipt(command["status"], payload)
            return None
        if status not in legacy or "deliveryId" in receipt:
            return None
        if (payload.get("method") == "channels.send" and "pluginId" not in payload
                and receipt.get("pluginId") not in (None, "momo-qq", "momo-wechat")):
            return None
        for key in ("accountId", "peerId", "pluginId"):
            if receipt.get(key) is not None and payload.get(key) is not None and str(receipt[key]) != str(payload[key]):
                return None

        encoded = json.dumps(receipt, ensure_ascii=False)
        conn.execute("INSERT INTO command_receipts(command_id,receipt,at) VALUES(?,?,?)",
                     (command_id, encoded, db.now_iso()))
        previous = command["status"]
        changed = False
        # Keep late observations for diagnosis. Only a successful receipt can
        # supersede a terminal fact, including a previously closed unknown.
        if previous not in {"completed", "delivered", "failed", "closed_unknown"} or status in {"completed", "delivered"}:
            conn.execute("UPDATE outbox SET status=?,receipt=? WHERE command_id=?", (status, encoded, command_id))
            changed = status != previous

        if payload.get("method") == "channels.action" and payload.get("action") in {"message.send", "private.send", "group.send", "media.send"}:
            from .qq_delivery import reconcile_late
            reconcile_late(conn, command["run_id"])
        if payload.get("method") == "channels.send" and status in {"completed", "delivered"}:
            from .checkpoint import record_external_reply
            if record_external_reply(conn, command, payload) and payload.get("segment") is not None:
                changed = changed or not payload["segment"].get("presented")
                payload["segment"]["presented"] = True
                conn.execute("UPDATE outbox SET payload=? WHERE command_id=?", (json.dumps(payload), command_id))
    if changed and payload.get("method") in {"channels.send", "channels.action"}:
        phone_events.changed("delivery")
    return AppliedReceipt(previous, payload)
