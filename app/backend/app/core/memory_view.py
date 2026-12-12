"""The same committed memory projection serves the renderer, web and agent."""

import sqlite3


# Manual and legacy facts lack provenance. A source-bound fact is visible
# only after at least one of its original messages has been acknowledged.
ACTIVE_SQL = """(NOT EXISTS (SELECT 1 FROM memory_sources ms WHERE ms.memory_id=m.id)
    OR EXISTS (SELECT 1 FROM memory_sources ms JOIN messages e ON e.event_id=ms.event_id
               WHERE ms.memory_id=m.id AND e.visible=1))"""

_VIEW = f"""CREATE VIEW visible_memories AS
    SELECT m.rowid AS ordinal, m.id, m.content, m.created_at, m.pinned,
           coalesce(a.audience,'owner') AS audience
    FROM memories m LEFT JOIN memory_audiences a ON a.memory_id=m.id
    WHERE {ACTIVE_SQL}"""


def install(connection: sqlite3.Connection) -> None:
    # A restored archive cannot supply its own visibility rules.
    with connection:
        connection.execute("""CREATE TABLE IF NOT EXISTS memory_audiences(
            memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
            audience TEXT NOT NULL)""")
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
