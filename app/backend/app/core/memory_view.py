"""The same committed memory projection serves the renderer, web and agent."""

import sqlite3


# Only a local legacy event may omit its audience. QQ also supports confirmed
# owner DMs. A new provider never inherits that exception from a restored run.
EVENT_AUDIENCE = """CASE
    WHEN e.source IN ('meeting','legacy') THEN
        CASE WHEN ra.audience IS NULL OR ra.audience='owner' THEN 'owner' END
    WHEN e.source IN ('qq','wechat','virtual') THEN
        CASE WHEN ra.audience NOT GLOB 'im:*' THEN ra.audience END
    WHEN ra.audience!='owner' THEN ra.audience END"""


def _provenance(*, confirmed: bool):
    # Keep manual notes inexpensive. Source-bound reads use indexed point
    # lookups and require one matching event, never another audience's ACK.
    return f"""(NOT EXISTS (SELECT 1 FROM memory_sources ms WHERE ms.memory_id=m.id)
        OR EXISTS (SELECT 1 FROM memory_sources ms JOIN messages e ON e.event_id=ms.event_id
                   LEFT JOIN run_audiences ra ON ra.run_id=e.run_id
                   WHERE ms.memory_id=m.id AND e.session_id='live' {'AND e.visible=1' if confirmed else ''}
                     AND {EVENT_AUDIENCE}=coalesce(a.audience,'owner')))"""


# An in-flight tool may edit a fact it just created before the display ACK.
BOUND_SQL = _provenance(confirmed=False)
# The vector writer uses this predicate without joining memory_audiences.
ACTIVE_SQL = "EXISTS (SELECT 1 FROM visible_memories v WHERE v.id=m.id)"

_VIEW = f"""CREATE VIEW visible_memories AS
    SELECT m.rowid AS ordinal, m.id, m.content, m.created_at, m.pinned,
           coalesce(a.audience,'owner') AS audience
    FROM memories m LEFT JOIN memory_audiences a ON a.memory_id=m.id
    WHERE {_provenance(confirmed=True)}"""


def _restore_qq_bindings(connection):
    """Recover older QQ bindings only from an unambiguous matching inbox row."""
    columns = {row[1] for row in connection.execute("PRAGMA table_info(inbox)")}
    if not {"run_id", "source", "audience"} <= columns:
        return
    connection.execute("""
        INSERT OR IGNORE INTO run_audiences(run_id,audience)
        SELECT i.run_id, i.audience FROM inbox i
        WHERE i.run_id IN (
            SELECT e.run_id FROM memory_sources ms JOIN messages e ON e.event_id=ms.event_id
            WHERE e.source='qq' AND NOT EXISTS (SELECT 1 FROM run_audiences ra WHERE ra.run_id=e.run_id)
        )
        GROUP BY i.run_id HAVING count(*)=1 AND i.source='qq' AND trim(i.audience)!=''
                              AND i.audience NOT GLOB 'im:*'
    """)


def install(connection: sqlite3.Connection) -> None:
    # A restored archive cannot supply its own visibility rules.
    with connection:
        connection.execute("""CREATE TABLE IF NOT EXISTS memory_audiences(
            memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
            audience TEXT NOT NULL)""")
        connection.execute("CREATE TABLE IF NOT EXISTS run_audiences(run_id TEXT PRIMARY KEY,audience TEXT NOT NULL)")
        connection.execute("CREATE INDEX IF NOT EXISTS memory_sources_event ON memory_sources(event_id,memory_id)")
        _restore_qq_bindings(connection)
        row = connection.execute(
            "SELECT sql FROM sqlite_master WHERE name='visible_memories'"
        ).fetchone()
        if not row or row[0] != _VIEW:
            connection.execute("DROP VIEW IF EXISTS visible_memories")
            connection.execute(_VIEW)
        # SQLite defers view column resolution until first use.
        connection.execute(
            "SELECT id, content, created_at, pinned, audience, ordinal FROM visible_memories LIMIT 0"
        )
