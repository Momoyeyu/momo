"""Durable inbox/outbox state for dispatch, recovery and visible delivery receipts."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
import sqlite3

from ..core import db


@dataclass(frozen=True)
class AppliedReceipt:
    """Original command context for effects that run only after commit."""
    previous_status: str
    payload: dict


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
        c.execute("CREATE INDEX IF NOT EXISTS qq_inbox_run ON inbox(run_id) WHERE source='qq'")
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
        c.execute("UPDATE inbox SET status='held_inactive' WHERE status IN ('queued','held_focus','held_interrupt','held_paused') AND source!='meeting'")
        c.execute("UPDATE inbox SET status='interrupted' WHERE source='meeting' AND status='queued'")
        c.execute("UPDATE outbox SET status='unknown' WHERE status IN ('pending','executing')")


def retire_after_restore() -> None:
    """Retire work from the replaced profile without resubmitting an external command."""
    with db.tx() as c:
        c.execute("UPDATE inbox SET status='interrupted' WHERE status IN ('processing','queued','held_inactive','held_focus','held_paused','held_interrupt')")
        c.execute("UPDATE outbox SET status='unknown' WHERE status IN ('pending','executing')")


def unknown_commands(*, newest_first: bool = False) -> list[sqlite3.Row]:
    sql = "SELECT * FROM outbox WHERE status='unknown'"
    return db.query(sql + (" ORDER BY at DESC" if newest_first else ""))


def find_command(command_id: str) -> sqlite3.Row | None:
    rows = db.query("SELECT * FROM outbox WHERE command_id=?", (command_id,))
    return rows[0] if rows else None


def has_started_command() -> bool:
    return bool(db.query("SELECT 1 FROM outbox WHERE status='started' LIMIT 1"))


def run_has_command(conn: sqlite3.Connection, run_id: str) -> bool:
    """Check alongside any retry decision in the caller's existing transaction."""
    return conn.execute("SELECT 1 FROM outbox WHERE run_id=? LIMIT 1", (run_id,)).fetchone() is not None


def _command_payload(method: str, params: dict) -> dict:
    fields = ("pluginId", "accountId", "peerId", "policyRevision", "action", "selfId")
    payload = {"method": method, **{key: params[key] for key in fields if key in params}}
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
    elif action == "message.send":
        labels = {
            "sticker":"[QQ表情包]", "attachment":"[QQ附件]", "voice":"[QQ语音]", "mention":"[QQ提及]",
            "quote":"[QQ引用]", "forward":"[QQ聊天记录]", "forward_single":"[QQ转发消息]", "video":"[QQ视频]",
        }
        display = []
        for part in arguments["parts"]:
            kind = part["type"]
            if kind == "text":
                display.append(part["text"])
            elif kind == "face":
                display.append(f"[QQ表情 #{part['faceId']}]")
            else:
                display.append(labels[kind])
        payload["displayText"] = "".join(display)
    return payload


def register_command(run_id: str, command_id: str, epoch: int, method: str, params: dict,
                     *, segment: dict | None = None) -> bool:
    """Commit pending state before dispatch. Return False if this run already submitted the segment."""
    payload = _command_payload(method, params)
    if segment is not None:
        payload["segment"] = segment
    with db.tx() as conn:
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
        conn.execute("UPDATE outbox SET status=? WHERE command_id=? AND status IN ('pending','executing')",
                     (status, command_id))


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
    command_id = receipt.get("commandId")
    status = receipt.get("status")
    if not command_id or status not in {"unknown", "started", "stopped", "completed", "delivered", "failed", "closed_unknown"}:
        return None

    ensure_schema()
    with db.tx() as conn:
        command = conn.execute("SELECT * FROM outbox WHERE command_id=?", (command_id,)).fetchone()
        if command is None:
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
        for key in ("accountId", "peerId", "pluginId"):
            if receipt.get(key) is not None and payload.get(key) is not None and str(receipt[key]) != str(payload[key]):
                return None

        encoded = json.dumps(receipt, ensure_ascii=False)
        conn.execute("INSERT INTO command_receipts(command_id,receipt,at) VALUES(?,?,?)",
                     (command_id, encoded, db.now_iso()))
        previous = command["status"]
        # Keep late observations for diagnosis. Only a successful receipt can
        # supersede a terminal fact, including a previously closed unknown.
        if previous not in {"completed", "delivered", "failed", "closed_unknown"} or status in {"completed", "delivered"}:
            conn.execute("UPDATE outbox SET status=?,receipt=? WHERE command_id=?", (status, encoded, command_id))

        if payload.get("method") == "channels.action" and payload.get("action") in {"message.send", "private.send", "group.send", "media.send"}:
            from .qq_delivery import reconcile_late
            reconcile_late(conn, command["run_id"])
        if payload.get("method") == "channels.send" and status in {"completed", "delivered"}:
            from .checkpoint import record_external_reply
            if record_external_reply(conn, command, payload) and payload.get("segment") is not None:
                payload["segment"]["presented"] = True
                conn.execute("UPDATE outbox SET payload=? WHERE command_id=?", (json.dumps(payload), command_id))
    return AppliedReceipt(previous, payload)
