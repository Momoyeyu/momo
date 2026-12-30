"""Bounded, local evidence for interrupted replies. Never infer words heard."""

from __future__ import annotations

import json
import sqlite3

from ..core import db

MAX_LINES = 32


@db.once_per_connection
def schema():
    with db._lock:
        db.conn().execute("""
            CREATE TABLE IF NOT EXISTS reply_playback(
                event_id TEXT PRIMARY KEY REFERENCES messages(event_id) ON DELETE CASCADE,
                run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
                state TEXT NOT NULL CHECK(state IN ('rendered','drained')))
        """)


def record(conn: sqlite3.Connection, run_id: str, entries) -> None:
    """Validate against the visible prefix inside the existing stop transaction.

    Evidence is optional. Ignore the entire batch on inconsistent identity
    or order, and never let a recording failure undo a stop.
    """
    if not entries or len(entries) > MAX_LINES:
        return
    conn.execute("SAVEPOINT playback_batch")
    try:
        _record(conn, run_id, entries)
    except sqlite3.Error:
        # If SQLite already aborted the *outer* transaction there is no
        # successful stop to report. Only recover statement-local errors.
        if not conn.in_transaction:
            raise
        conn.execute("ROLLBACK TO playback_batch")
    conn.execute("RELEASE playback_batch")


def _record(conn, run_id, entries):
    visible = conn.execute("""
        SELECT m.event_id, m.seq FROM messages m
        JOIN runs r ON r.id=m.run_id JOIN run_audiences a ON a.run_id=m.run_id
        WHERE m.run_id=? AND m.session_id=? AND m.source='meeting' AND r.source='meeting'
          AND a.audience='owner' AND r.external_message_id IS NULL AND m.external_message_id IS NULL
          AND m.role='assistant' AND m.visible=1 AND length(m.display_text)>0
          AND NOT EXISTS (SELECT 1 FROM messages x JOIN suppressed_sources s ON x.event_id=s.event_id
                          WHERE x.run_id=m.run_id)
    """, (run_id, db.LIVE_ID))
    order = dict(visible)
    previous = -1
    rows = []
    for event_id, state in entries:
        seq = order.get(event_id, -1)
        if seq <= previous or state not in ("rendered", "drained"):
            return
        rows.append((event_id, run_id, state))
        previous = seq
    schema()
    receipt = conn.executemany("INSERT INTO reply_playback(event_id,run_id,state) VALUES(?,?,?)", rows)
    if receipt.rowcount != len(rows):
        raise sqlite3.IntegrityError("Incomplete playback batch")


def observations(run_ids):
    """Read visible local sentences only. Mark just the final displayed line."""
    if not run_ids:
        return {}
    schema()
    rows = db.query("""
        SELECT m.event_id, p.state, m.seq=max(m.seq) OVER (PARTITION BY m.run_id) AS last
        FROM messages m JOIN runs r ON r.id=m.run_id JOIN run_audiences a ON a.run_id=m.run_id
        LEFT JOIN reply_playback p ON p.event_id=m.event_id AND p.run_id=m.run_id
        WHERE m.run_id IN (SELECT value FROM json_each(?)) AND m.session_id=?
          AND r.status='interrupted' AND m.source='meeting' AND r.source='meeting'
          AND a.audience='owner' AND m.role='assistant' AND m.visible=1
          AND m.external_message_id IS NULL AND r.external_message_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM messages x JOIN suppressed_sources s ON x.event_id=s.event_id
                          WHERE x.run_id=m.run_id)
    """, (json.dumps(list(run_ids)), db.LIVE_ID))
    return {
        row["event_id"]: {
            **({"interrupted": True} if row["last"] else {}),
            **({"playback": row["state"]} if row["state"] in ("rendered", "drained") else {}),
        } for row in rows
    }


def previous_interruption(current_run: str) -> bool:
    """A single bit, no old text, for the immediately preceding local run."""
    # A new installation has no intro_runs before the first begin_turn.
    if not db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intro_runs'"):
        return False
    return bool(db.query("""
        SELECT 1 FROM runs r JOIN run_audiences a ON a.run_id=r.id
        WHERE r.rowid=(SELECT max(rowid) FROM runs WHERE source='meeting' AND id!=?)
          AND r.status='interrupted' AND a.audience='owner' AND r.external_message_id IS NULL
          AND EXISTS (SELECT 1 FROM messages m WHERE m.run_id=r.id AND m.session_id=?
                      AND m.visible=1 AND m.role='assistant' AND m.source='meeting')
          AND NOT EXISTS (SELECT 1 FROM intro_runs i WHERE i.run_id=r.id)
          AND NOT EXISTS (SELECT 1 FROM messages m JOIN suppressed_sources s ON m.event_id=s.event_id
                          WHERE m.run_id=r.id)
    """, (current_run, db.LIVE_ID)))
