"""SQLite projection for the phone. Store positions, never a second copy of chat."""

import sqlite3


# Pre-IM phone rows may have no pluginId. Keep them readable only when
# neither side of the command names another provider or carries an IM route.
# Use the same expression in the indexes and reads so LIMIT applies within QQ.
QQ_OUTBOX = " AND ".join(
    f"""coalesce(json_extract({column},'$.pluginId'),'momo-qq')='momo-qq'
        AND coalesce(json_extract({column},'$.source'),'qq')='qq'
        AND coalesce(json_extract({column},'$.provider'),'qq')='qq'
        AND coalesce(json_extract({column},'$.tenantId'),'')=''
        AND coalesce(json_extract({column},'$.recipient'),'')=''"""
    for column in ("payload", "receipt")
)
# A legacy display entry alone never authorizes a quote or confirms a send.
QQ_COMMAND = f"json_extract(payload,'$.pluginId')='momo-qq' AND {QQ_OUTBOX}"
QQ_SENT = f"status IN ('completed','delivered') AND json_extract(payload,'$.displayText')!='' AND {QQ_OUTBOX}"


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
    conn.execute("DROP INDEX IF EXISTS qq_phone_outgoing")
    if "receipt" in {row["name"] for row in conn.execute("PRAGMA table_info(outbox)")}:
        conn.execute("DROP INDEX IF EXISTS qq_phone_operations")
        conn.execute("DROP INDEX IF EXISTS qq_phone_sent")
        conn.execute(f"""CREATE INDEX IF NOT EXISTS qq_phone_operations_scoped ON outbox(
            json_extract(payload,'$.accountId'),json_extract(payload,'$.selfId'),
            json_extract(payload,'$.peerId'),at DESC)
            WHERE json_extract(payload,'$.peerId') IS NOT NULL AND {QQ_OUTBOX}""")
        # SQLite appends rowid ascending. Reading this index backwards gives
        # newest time and insertion first, even for a batch with identical times.
        conn.execute(f"""CREATE INDEX IF NOT EXISTS qq_phone_sent_scoped ON outbox(
            json_extract(payload,'$.accountId'),json_extract(payload,'$.selfId'),
            json_extract(payload,'$.peerId'),at) WHERE {QQ_SENT}""")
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
    scoped = "source" in {row["name"] for row in conn.execute("PRAGMA table_info(messages)")}
    def visible(prefix=""):
        source = f" AND {prefix}source='qq'" if scoped else ""
        return f"{prefix}role='assistant' AND {prefix}visible=1{source}"

    def newest(run):
        return f"""(SELECT max(seq) FROM messages WHERE run_id={run}
                    AND {visible()})"""

    # One-time upgrade of projections built before messages were provider scoped.
    upgrade = scoped and conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='qq_reply_insert'"
    ).fetchone()
    if upgrade:
        for op in ("attach", "rebind", "insert", "delete", "show", "hide"):
            conn.execute(f"DROP TRIGGER IF EXISTS qq_reply_{op}")
    adding = "qq_reply_seq" not in {row["name"] for row in conn.execute("PRAGMA table_info(inbox)")}
    if adding:
        conn.execute("ALTER TABLE inbox ADD COLUMN qq_reply_seq INTEGER")
    if adding or upgrade:
        conn.execute(f"""UPDATE inbox SET qq_reply_seq={newest('inbox.run_id')}
            WHERE source='qq' AND (qq_reply_seq IS NOT NULL OR run_id IN (
                SELECT run_id FROM messages WHERE {visible()}
            ))""")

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
    insert_trigger = "qq_reply_insert_scoped" if scoped else "qq_reply_insert"
    conn.execute(f"""CREATE TRIGGER IF NOT EXISTS {insert_trigger} AFTER INSERT ON messages
        WHEN {visible('NEW.')}
        BEGIN
            UPDATE inbox SET qq_reply_seq=NEW.seq WHERE run_id=NEW.run_id AND source='qq'
                AND (qq_reply_seq IS NULL OR qq_reply_seq<NEW.seq);
        END""")
    for op, event, ref in (
        ("delete", "DELETE", "OLD"),
        ("show", "UPDATE OF visible,role,run_id,seq,source", "NEW"),
        ("hide", "UPDATE OF visible,role,run_id,seq,source", "OLD"),
    ):
        conn.execute(f"""CREATE TRIGGER IF NOT EXISTS qq_reply_{op} AFTER {event} ON messages
            WHEN {visible(ref+'.')}
            BEGIN
                UPDATE inbox SET qq_reply_seq={newest(ref+'.run_id')}
                WHERE run_id={ref}.run_id AND source='qq';
            END""")
