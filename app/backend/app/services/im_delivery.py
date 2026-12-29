"""Authenticated text delivery. Only the original command can advance its own text prefix."""
from __future__ import annotations

import json

from pydantic import ValidationError

from ..contracts.im import IMReceipt, IMRoute
from . import im_identity

_FAILURES = {
    "unknown": "OUTCOME_UNKNOWN",
    "failed": "NOT_SENT",
    "unsupported": "UNSUPPORTED",
    "cancelled": "CANCELLED",
}
_ROUTE = ("pluginId", "accountId", "peerId", "channelId", "deliveryId")


def validated(command, payload, receipt):
    """Return a minimal receipt, ignoring platform bodies (including diagnostic text)."""
    required = dict(commandId=command["command_id"], runId=command["run_id"], activityEpoch=command["epoch"])
    required.update((k, payload.get(k)) for k in _ROUTE)
    if any(v is None or type(receipt.get(k)) is not type(v) or receipt[k] != v for k, v in required.items()):
        return None
    for key in IMRoute.model_fields:
        if key != "externalMessageId" and key in receipt:
            if type(receipt[key]) is not type(payload.get(key)) or receipt[key] != payload.get(key):
                return None
    status = receipt["status"]
    if status == "accepted":
        try:
            evidence = IMReceipt(status=status, externalMessageId=receipt.get("externalMessageId"))
        except ValidationError:
            return None
    elif status in _FAILURES:
        try:
            evidence = IMReceipt(status=status, code=receipt.get("code") or _FAILURES[status])
        except ValidationError:
            evidence = IMReceipt(status=status, code=_FAILURES[status])
    else:
        return None
    return {**required, **evidence.model_dump(exclude_none=True)}


def hold_following(conn, payload):
    """Block this connection's other turns together with the uncertain write."""
    conn.execute("""UPDATE inbox SET status='held_unknown'
        WHERE source=? AND account_id=? AND policy_revision=? AND im_event IS NOT NULL
          AND status IN ('queued','held_inactive','held_focus','held_interrupt','held_paused')
          AND json_extract(im_event,'$.channelId')=?""",
        (payload["source"], payload["accountId"], str(payload["policyRevision"]), payload["channelId"]))


def final_status(conn, run_id, status):
    """A late fact may win either side of the consumer's final inbox update."""
    if status != "unknown":
        return status
    row = conn.execute("""SELECT o.status,result.status AS turn FROM outbox o
             JOIN runs result ON result.id=o.run_id WHERE o.run_id=?
             AND json_extract(o.payload,'$.deliveryId') IS NOT NULL
             ORDER BY json_extract(o.payload,'$.segment.index') DESC LIMIT 1""", (run_id,)).fetchone()
    if not row:
        return status
    if row["status"] == "accepted":
        # Preserve the published prefix without regenerating a skipped suffix.
        return "completed" if row["turn"] == "shown" else "interrupted"
    if row["status"] in {"failed", "unsupported", "cancelled", "closed_unknown"}:
        return row["status"]
    return status


def apply(conn, command, payload, incoming):
    """Advance pending/unknown at most once. A late receipt is evidence, never a new command."""
    from .checkpoint import record_external_reply
    from ..core import db

    receipt = validated(command, payload, incoming)
    if not receipt or payload.get("method") != "channels.send":
        return False
    previous, status = command["status"], receipt["status"]
    if previous not in {"pending", "executing", "started", "unknown", "closed_unknown"}:
        return False
    if previous == "closed_unknown" and status != "accepted":
        return False
    if previous == "unknown" and status == previous and command["receipt"]:
        return False
    run_id = command["run_id"]
    row = conn.execute("SELECT * FROM inbox WHERE run_id=?", (run_id,)).fetchone()
    event = im_identity.stored_event(row)
    if not event or not im_identity.matches_route(payload, event):
        return False
    encoded = json.dumps(receipt, separators=(",", ":"))
    if status == "accepted":
        if not record_external_reply(conn, command, payload):
            return False
        payload["segment"]["presented"] = True
    conn.execute("INSERT INTO command_receipts(command_id,receipt,at) VALUES(?,?,?)",
                 (command["command_id"], encoded, db.now_iso()))
    conn.execute("UPDATE outbox SET status=?,payload=?,receipt=? WHERE command_id=?",
                 (status, json.dumps(payload), encoded, command["command_id"]))
    if status == "unknown":
        hold_following(conn, payload)
    elif previous in {"unknown", "closed_unknown"}:
        conn.execute("""UPDATE inbox SET status=? WHERE run_id=? AND im_event IS NOT NULL
                        AND status IN ('unknown','closed_unknown')""",
                     (final_status(conn, run_id, "unknown"), run_id))
    return True
