"""SQLite projection for the phone. Store positions, never a second copy of chat."""

import sqlite3


# The fallback query uses these exact predicates, so a numeric placeholder or
# a long stretch of anonymous events never hides an older useful label.
SENDER = "coalesce(nullif(sender_id,''),peer_id)"
HAS_GROUP_NAME = """nullif(nullif(nullif(trim(json_extract(qq_metadata,'$.groupName')),''),
                                  peer_id),substr(peer_id,7)) IS NOT NULL"""
HAS_SENDER_NAME = "coalesce(" + ",".join(
    f"nullif(nullif(trim(json_extract(qq_metadata,'$.{field}')),''),{SENDER})"
    for field in ("remark", "nickname", "groupCard")
) + ") IS NOT NULL"


def install(conn: sqlite3.Connection) -> None:
    # All runs (including local tools) are looked up by run ID for authorization.
    conn.execute("CREATE INDEX IF NOT EXISTS inbox_run ON inbox(run_id, seq DESC)")
    conn.execute("""CREATE INDEX IF NOT EXISTS qq_phone_operations ON outbox(
        json_extract(payload,'$.accountId'),json_extract(payload,'$.selfId'),
        json_extract(payload,'$.peerId'),at DESC) WHERE json_extract(payload,'$.peerId') IS NOT NULL""")
    # SQLite appends rowid ascending. Reading this index backwards gives
    # newest time and insertion first, even for a batch with identical times.
    conn.execute("DROP INDEX IF EXISTS qq_phone_outgoing")
    conn.execute("""CREATE INDEX IF NOT EXISTS qq_phone_sent ON outbox(
        json_extract(payload,'$.accountId'),json_extract(payload,'$.selfId'),
        json_extract(payload,'$.peerId'),at) WHERE status IN ('completed','delivered')
          AND json_extract(payload,'$.displayText')!=''""")
    # inbox_run and the existing messages_run cover the old phone lookups.
    # On upgrade, release the redundant pages for reuse by SQLite.
    conn.execute("DROP INDEX IF EXISTS qq_inbox_lookup")
    conn.execute("DROP INDEX IF EXISTS visible_replies")

    conn.execute(f"""CREATE INDEX IF NOT EXISTS qq_named_groups ON inbox(account_id,self_id,peer_id,seq DESC)
        WHERE source='qq' AND substr(peer_id,1,6)='group:' AND {HAS_GROUP_NAME}""")
    conn.execute(f"""CREATE INDEX IF NOT EXISTS qq_named_senders ON inbox(account_id,self_id,peer_id,{SENDER},seq DESC)
        WHERE source='qq' AND {HAS_SENDER_NAME}""")

    # Derive the last visible reply in the same transaction as a visibility
    # change. This covers late receipts, partial delivery and an interrupted run.
    def newest(run):
        return f"""(SELECT max(seq) FROM messages WHERE run_id={run}
                    AND role='assistant' AND visible=1)"""

    if "qq_reply_seq" not in {row["name"] for row in conn.execute("PRAGMA table_info(inbox)")}:
        conn.execute("ALTER TABLE inbox ADD COLUMN qq_reply_seq INTEGER")
        conn.execute(f"""UPDATE inbox SET qq_reply_seq={newest('inbox.run_id')}
            WHERE source='qq' AND run_id IN (
                SELECT run_id FROM messages WHERE role='assistant' AND visible=1
            )""")

    conn.execute("""CREATE INDEX IF NOT EXISTS qq_last_reply
        ON inbox(account_id,self_id,peer_id,qq_reply_seq DESC)
        WHERE source='qq' AND qq_reply_seq IS NOT NULL""")

    # Inbox rows normally predate their replies. Rebinding a retry, restoring
    # an old profile or adding an already populated run must also work.
    for op, event in (("attach", "INSERT"), ("rebind", "UPDATE OF source,run_id")):
        conn.execute(f"""CREATE TRIGGER IF NOT EXISTS qq_reply_{op} AFTER {event} ON inbox
            WHEN NEW.source='qq' AND NEW.qq_reply_seq IS NOT {newest('NEW.run_id')}
            BEGIN UPDATE inbox SET qq_reply_seq={newest('NEW.run_id')} WHERE seq=NEW.seq; END""")
    # The common insert path does not have to read the message it just wrote.
    conn.execute("""CREATE TRIGGER IF NOT EXISTS qq_reply_insert AFTER INSERT ON messages
        WHEN NEW.role='assistant' AND NEW.visible=1
        BEGIN
            UPDATE inbox SET qq_reply_seq=NEW.seq WHERE run_id=NEW.run_id AND source='qq'
                AND (qq_reply_seq IS NULL OR qq_reply_seq<NEW.seq);
        END""")
    for op, event, ref in (
        ("delete", "DELETE", "OLD"),
        ("show", "UPDATE OF visible,role,run_id,seq", "NEW"),
        ("hide", "UPDATE OF visible,role,run_id,seq", "OLD"),
    ):
        conn.execute(f"""CREATE TRIGGER IF NOT EXISTS qq_reply_{op} AFTER {event} ON messages
            WHEN {ref}.role='assistant' AND {ref}.visible=1
            BEGIN
                UPDATE inbox SET qq_reply_seq={newest(ref+'.run_id')}
                WHERE run_id={ref}.run_id AND source='qq';
            END""")
