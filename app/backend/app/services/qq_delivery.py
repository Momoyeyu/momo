"""Correlate an inbound QQ turn with its explicit outgoing messages."""
import json

from ..core import db
from .qq_history_index import QQ_COMMAND

# Display and delivery reconciliation share the same account and peer boundary.
_SAME_CHAT_SEND = f"""
    json_extract(o.payload,'$.method')='channels.action'
    AND json_extract(o.payload,'$.action') IN ('message.send','media.send','group.send','private.send')
    AND {QQ_COMMAND}
    AND json_extract(o.payload,'$.selfId')=i.self_id
    AND json_extract(o.payload,'$.accountId')=i.account_id
    AND json_extract(o.payload,'$.peerId')=i.peer_id
"""


def delivery_outcome(run_id, conn=None):
    """Distinguish a confirmed tool-only reply from a write that must not be replayed."""
    if conn is None:
        with db._lock:
            return delivery_outcome(run_id, db.conn())
    if not run_id or len(conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('inbox','outbox')").fetchall()) != 2:
        return None
    rows = conn.execute(f"""
        SELECT o.status,
               json_extract(o.receipt,'$.deliveryStatus') AS delivery,
               json_extract(o.receipt,'$.externalMessageId') AS message_id,
               json_type(o.receipt,'$.externalMessageId') AS message_id_type
        FROM inbox i JOIN outbox o ON o.run_id=i.run_id
        WHERE i.source='qq' AND i.run_id=?
          AND {_SAME_CHAT_SEND}
    """, (run_id,))
    confirmed = False
    for row in rows:
        if row['status'] in {'pending','executing','unknown','closed_unknown'}:
            return 'unknown'
        if row['status'] in {'completed','delivered'}:
            if row['delivery'] != 'provider_accepted' or row['message_id_type'] != 'text' or not row['message_id'].strip():
                return 'unknown'
            confirmed = True
    return 'confirmed' if confirmed else None


def with_sent_messages(messages, inbox):
    """Attach accepted tool sends to their visible question on the same history page.

    This read never appends to the model transcript or advances its sequence.
    A later receipt can make a previously unknown send visible on the next read.
    """
    requests = {m["runId"]: m for m in messages
                if m.get("source") == "qq" and m["role"] == "user" and m["runId"] in inbox}
    if not requests:
        return messages
    # Look up these exact SQLite primary keys. A scan of all rows for
    # source='qq' grows with account age even for a single page.
    rows = db.query(f"""
        SELECT r.key AS target, i.account_id, i.peer_id, i.self_id, o.command_id, o.at,
               json_extract(o.payload,'$.displayText') AS body,
               json_extract(o.payload,'$.displayParts') AS parts
        FROM json_each(?) r CROSS JOIN inbox i ON i.seq=r.value
        CROSS JOIN outbox o ON o.run_id=i.run_id
        WHERE i.source='qq' AND (i.run_id=r.key OR i.retry_of=r.key)
          AND {_SAME_CHAT_SEND}
          AND o.status IN ('completed','delivered') AND json_extract(o.payload,'$.displayText')!=''
          AND json_extract(o.receipt,'$.deliveryStatus')='provider_accepted'
          AND json_type(o.receipt,'$.externalMessageId')='text'
          AND trim(json_extract(o.receipt,'$.externalMessageId'))!=''
        ORDER BY o.rowid
    """, (json.dumps({run: inbox[run]["seq"] for run in requests}),))
    if not rows:
        return messages

    sent = {}
    for row in rows:
        question = requests[row["target"]]
        sent.setdefault(question["seq"], []).append({
            "source": "qq", "role": "assistant", "eventId": "qq-send:" + row["command_id"],
            "runId": question["runId"], "seq": question["seq"], "at": row["at"],
            "accountId": row["account_id"], "peerId": row["peer_id"], "senderId": row["self_id"],
            "text": row["body"], "displayParts": json.loads(row["parts"]) if row["parts"] else [row["body"]],
        })
    transcript = []
    for message in messages:
        transcript.append(message)
        transcript.extend(sent.get(message["seq"], ()))
    return transcript


def failure_code(event):
    """Keep diagnostics local and bounded, without provider bodies, tokens or messages."""
    message = str(event.get('message', '')).lower()
    if 'capacity' in message or 'budget' in message or 'context length' in message:
        return 'context_capacity'
    if 'timeout' in message or 'timed out' in message:
        return 'provider_timeout'
    if 'vision.' in message or 'image' in message:
        return 'vision_unavailable'
    if 'no response' in message or 'empty' in message:
        return 'empty_response'
    if 'disconnected' in message or 'unreachable' in message:
        return 'connection_lost'
    return 'generation_failed'

def finish_without_text(inbox_id, run_id, has_text, error):
    """Set terminal outcomes atomically with receipt inspection. Return True if settled."""
    with db.tx() as conn:
        delivered = delivery_outcome(run_id, conn)
        if delivered == 'unknown':
            status, code = 'unknown', 'send_unconfirmed'
        elif error or (delivered == 'confirmed' and not has_text):
            status = 'completed' if delivered else 'failed'
            code = failure_code(error) if error else None
        else:
            return False
        changed = conn.execute("UPDATE inbox SET status=?,failure_code=? WHERE source='qq' AND id=? AND run_id=?",
                               (status, code, inbox_id, run_id))
        if not changed.rowcount:
            return False
        if delivered == 'confirmed':
            conn.execute("UPDATE runs SET status='shown',updated_at=? WHERE source='qq' AND id=? AND status='unknown'",
                         (db.now_iso(), run_id))
        return True


def reconcile_late(conn, run_id):
    # No matching command is not evidence of rejection. A different adapter
    # can also report a late result while the QQ turn remains unresolved.
    row = conn.execute(f"""
        SELECT i.id FROM inbox i JOIN outbox o ON o.run_id=i.run_id
        WHERE i.source='qq' AND i.run_id=? AND i.status='unknown' AND i.failure_code='send_unconfirmed'
          AND {_SAME_CHAT_SEND} LIMIT 1
    """, (run_id,)).fetchone()
    if not row:
        return
    outcome = delivery_outcome(run_id, conn)
    if outcome != 'unknown':
        conn.execute("UPDATE inbox SET status=?,failure_code=? WHERE id=? AND run_id=?",
                     ('completed' if outcome else 'failed', None if outcome else 'send_rejected', row['id'], run_id))
        conn.execute("UPDATE runs SET status=?,updated_at=? WHERE source='qq' AND id=? AND status='unknown'",
                     ('shown' if outcome else 'failed', db.now_iso(), run_id))
