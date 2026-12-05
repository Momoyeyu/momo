"""Correlate an inbound QQ turn with its explicit outgoing messages."""
from ..core import db


def delivery_outcome(run_id, conn=None):
    """Distinguish a confirmed tool-only reply from a write that must not be replayed."""
    if conn is None:
        with db._lock:
            return delivery_outcome(run_id, db.conn())
    if not run_id or len(conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('inbox','outbox')").fetchall()) != 2:
        return None
    rows = conn.execute("""
        SELECT o.status,
               json_extract(o.receipt,'$.deliveryStatus') AS delivery,
               json_extract(o.receipt,'$.externalMessageId') AS message_id,
               json_type(o.receipt,'$.externalMessageId') AS message_id_type
        FROM inbox i JOIN outbox o ON o.run_id=i.run_id
        WHERE i.source='qq' AND i.run_id=?
          AND json_extract(o.payload,'$.method')='channels.action'
          AND json_extract(o.payload,'$.action') IN ('message.send','media.send','group.send','private.send')
          AND json_extract(o.payload,'$.pluginId')='momo-qq'
          AND json_extract(o.payload,'$.selfId')=i.self_id
          AND json_extract(o.payload,'$.accountId')=i.account_id
          AND json_extract(o.payload,'$.peerId')=i.peer_id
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
        conn.execute("UPDATE inbox SET status=?,failure_code=? WHERE id=? AND run_id=?",
                     (status, code, inbox_id, run_id))
        if delivered == 'confirmed':
            conn.execute("UPDATE runs SET status='shown',updated_at=? WHERE id=? AND status='unknown'",
                         (db.now_iso(), run_id))
        return True


def reconcile_late(conn, run_id):
    row = conn.execute("SELECT id FROM inbox WHERE source='qq' AND run_id=? AND status='unknown' AND failure_code='send_unconfirmed'", (run_id,)).fetchone()
    if not row:
        return
    outcome = delivery_outcome(run_id, conn)
    if outcome != 'unknown':
        conn.execute("UPDATE inbox SET status=?,failure_code=? WHERE id=? AND run_id=?",
                     ('completed' if outcome else 'failed', None if outcome else 'send_rejected', row['id'], run_id))
        conn.execute("UPDATE runs SET status=?,updated_at=? WHERE id=? AND status='unknown'",
                     ('shown' if outcome else 'failed', db.now_iso(), run_id))
