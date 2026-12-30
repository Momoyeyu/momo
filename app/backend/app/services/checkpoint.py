"""One continuous relationship: durable events, bounded context, immutable legacy slots.

Generated events are not conversation until the client acknowledges displayed text.
No compaction, interruption or failed request deletes the original event payload.
"""

from __future__ import annotations
import sqlite3
import hashlib
import json
from typing import Any
from ..core import db
from ..models import StoredMessage, CheckpointDetail, CheckpointMeta, first_meeting
from . import im_identity, message_display, reply_playback
from .run_context import audience, audience_scope as audience_scope, _excluded_run

LIVE_ID = db.LIVE_ID
PREVIEW_LEN = 40
now_iso = db.now_iso


def _scope_schema(c):
    c.execute("CREATE TABLE IF NOT EXISTS intro_runs(run_id TEXT PRIMARY KEY)")
    c.execute("CREATE TABLE IF NOT EXISTS run_audiences(run_id TEXT PRIMARY KEY,audience TEXT NOT NULL)")
    c.execute("CREATE TABLE IF NOT EXISTS run_retries(run_id TEXT PRIMARY KEY,origin_run_id TEXT NOT NULL)")
    c.execute("CREATE TABLE IF NOT EXISTS audience_summaries(audience TEXT PRIMARY KEY,summary TEXT NOT NULL DEFAULT '',cursor INTEGER NOT NULL DEFAULT -1,version INTEGER NOT NULL DEFAULT 0)")


@db.once_per_connection
def _ensure_scope():
    # May be called from onboarding's existing write transaction. Schema DDL
    # neither starts another transaction nor commits the caller's atomic work.
    with db._lock:
        _scope_schema(db.conn())



class CheckpointError(Exception):
    def __init__(self, message: str, kind: str = "gone") -> None:
        super().__init__(message)
        self.kind = kind


def generation() -> int:
    return int(
        db.query("SELECT generation FROM sessions WHERE id=?", (LIVE_ID,))[0][
            "generation"
        ]
    )


def summary_state() -> dict[str, Any]:
    _ensure_scope()
    if audience() != "owner":
        rows = db.query("SELECT * FROM audience_summaries WHERE audience=?", (audience(),))
        r = dict(rows[0]) if rows else {"summary": "", "cursor": -1, "version": 0}
        return {**r, "generation": generation()}
    r = db.query(
        "SELECT summary,summary_cursor,summary_version,generation FROM sessions WHERE id=?",
        (LIVE_ID,),
    )[0]
    return {
        "summary": r["summary"],
        "cursor": int(r["summary_cursor"]),
        "version": int(r["summary_version"]),
        "generation": int(r["generation"]),
    }


def live_summary() -> str:
    return str(summary_state()["summary"])


def context_message(row):
    return message_display.project([row], for_model=True)[0]


def _message(r: sqlite3.Row) -> StoredMessage:
    return message_display.project([r])[0]


def live_messages() -> list[StoredMessage]:
    return message_display.transcript(db.query(
        "SELECT * FROM messages WHERE session_id=? AND visible=1 ORDER BY seq", (LIVE_ID,)
    ))


def history_page(before_seq: int | None = None, limit: int = 100, *, wait_for_names=False) -> dict[str, Any]:
    limit = max(1, min(int(limit), 200))
    bound = int(before_seq) if before_seq is not None else 9223372036854775807
    rows = db.query(
        "SELECT * FROM messages WHERE session_id=? AND visible=1 AND seq<? ORDER BY seq DESC LIMIT ?",
        (LIVE_ID, bound, limit + 1),
    )
    more = len(rows) > limit
    selected = list(reversed(rows[:limit]))
    return {
        "messages": message_display.transcript(selected, wait_for_names=wait_for_names),
        "hasMore": more,
        "nextBefore": int(selected[0]["seq"]) if more and selected else None,
    }


def context_rows(
    *, after_summary: bool = True, limit: int | None = 80, oldest: bool = True
) -> list[dict[str, Any]]:
    _ensure_scope()
    with db._lock:
        include_intro = first_meeting.phase(db.conn()) != "completed"
    cursor = summary_state()["cursor"] if after_summary else -1
    rows = db.query(
        """SELECT m.* FROM messages m WHERE m.session_id=? AND m.visible=1 AND m.seq>? AND m.run_id!=?
        AND (? OR NOT EXISTS (SELECT 1 FROM intro_runs i WHERE i.run_id=m.run_id))
        AND COALESCE((SELECT a.audience FROM run_audiences a WHERE a.run_id=m.run_id),
                     CASE WHEN m.source IN ('meeting','legacy') THEN 'owner' END)=?
        AND NOT EXISTS (SELECT 1 FROM messages excluded JOIN suppressed_sources s ON s.event_id=excluded.event_id
                        WHERE excluded.run_id=m.run_id AND excluded.session_id=?) ORDER BY m.seq """
        + ("ASC" if oldest else "DESC")
        + " LIMIT ?",
        (LIVE_ID, cursor, _excluded_run.get(), int(include_intro), audience(), LIVE_ID, -1 if limit is None else max(1, min(limit, 200))),
    )
    # Revalidate both sides of a restored remote binding. A damaged index
    # must not give the owner or another group a foreign compacted summary.
    scoped_im = audience().startswith("im:")
    remote = {r["run_id"] for r in rows if scoped_im or r["source"] not in im_identity.RESERVED}
    if remote:
        verified = {}
        if db.query("SELECT 1 FROM pragma_table_info('inbox') WHERE name='im_event'"):
            for item in db.query("""SELECT * FROM inbox WHERE audience=?
                        AND run_id IN (SELECT value FROM json_each(?))""", (audience(), json.dumps(list(remote)))):
                if (event := im_identity.stored_event(item)) is not None:
                    verified[item["run_id"]] = event.source
        rows = [r for r in rows if r["run_id"] not in remote or verified.get(r["run_id"]) == r["source"]]
    if not oldest:
        rows = list(reversed(rows))
    return [
        dict(r)
        | {"text": r["display_text"] if r["display_text"] is not None else r["text"]}
        for r in rows
    ]


def context_messages(limit: int = 40, max_chars: int = 24000) -> list[StoredMessage]:
    # Slice by explicit run boundaries; oversized individual text is clipped only
    # in this prompt projection. The player's original history remains untouched.
    rows = context_rows(limit=max(1, limit) + 1, oldest=False)
    selected = []
    size = 0
    for r in reversed(rows):
        if len(selected) >= max(1, limit) or size + len(r["text"]) > max_chars:
            break
        selected.append(r)
        size += len(r["text"])
    selected.reverse()
    if selected:
        first = selected[0]["run_id"]
        if rows and any(
            r["run_id"] == first for r in rows[: len(rows) - len(selected)]
        ):
            selected = [r for r in selected if r["run_id"] != first]
    return message_display.project(selected)


def _next_seq(c: sqlite3.Connection, sid: str) -> int:
    return int(
        c.execute(
            "SELECT COALESCE(MAX(seq)+1,0) FROM messages WHERE session_id=?", (sid,)
        ).fetchone()[0]
    )


def current_run(gen: int, at: str) -> str | None:
    rows = db.query(
        "SELECT id FROM runs WHERE generation=? AND at=? ORDER BY rowid DESC LIMIT 1",
        (gen, at),
    )
    return str(rows[0]["id"]) if rows else None


def _run(c, gen, at, run_id=None):
    if run_id:
        return c.execute(
            "SELECT * FROM runs WHERE id=? AND generation=?", (run_id, gen)
        ).fetchone()
    return c.execute(
        "SELECT * FROM runs WHERE generation=? AND at=? ORDER BY rowid DESC LIMIT 1",
        (gen, at),
    ).fetchone()


def _insert(
    c, role, text, at, run_id, source="meeting", external_message_id=None, visible=False
):
    if first_meeting.phase(c) != "completed":
        _scope_schema(c)
        c.execute("INSERT OR IGNORE INTO intro_runs(run_id) VALUES(?)", (run_id,))
    eid = db.new_id(32)
    c.execute(
        """INSERT INTO messages(session_id,seq,role,text,at,event_id,run_id,source,external_message_id,status,visible)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
        (
            LIVE_ID,
            _next_seq(c, LIVE_ID),
            role,
            text,
            at,
            eid,
            run_id,
            source,
            external_message_id,
            "shown" if visible else "generated",
            int(visible),
        ),
    )
    c.execute("UPDATE sessions SET updated_at=? WHERE id=?", (at, LIVE_ID))
    return eid


def begin_turn(
    text: str,
    gen: int,
    at: str,
    *,
    run_id: str | None = None,
    source: str = "meeting",
    external_message_id: str | None = None,
    retry_of: str | None = None,
    observation: dict | None = None,
) -> bool:
    with db.tx() as c:
        _scope_schema(c)
        if int(c.execute("SELECT generation FROM sessions WHERE id=?", (LIVE_ID,)).fetchone()[0]) != gen:
            return False
        rid = run_id or db.new_id(32)
        if retry_of:
            origin = c.execute("SELECT r.source,a.audience,m.text FROM runs r JOIN messages m ON m.run_id=r.id AND m.role='user' LEFT JOIN run_audiences a ON a.run_id=r.id WHERE r.id=?", (retry_of,)).fetchone()
            if not origin or origin["source"] != source or origin["text"] != text or (origin["audience"] or "owner") != audience():
                return False
            external_message_id = None
        if (
            external_message_id
            and c.execute(
                "SELECT 1 FROM runs WHERE source=? AND external_message_id=?",
                (source, external_message_id),
            ).fetchone()
        ):
            return False
        if c.execute("SELECT 1 FROM runs WHERE id=?", (rid,)).fetchone():
            return False
        c.execute(
            "INSERT INTO runs VALUES(?,?,?,?,?,?,?,?)",
            (
                rid,
                gen,
                at,
                source,
                external_message_id,
                "processing",
                now_iso(),
                now_iso(),
            ),
        )
        c.execute("INSERT INTO run_audiences VALUES(?,?)", (rid, audience()))
        if retry_of:
            c.execute("INSERT INTO run_retries VALUES(?,?)", (rid, retry_of))
        elif observation is not None:
            c.execute("CREATE TABLE IF NOT EXISTS run_observations(run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,source TEXT NOT NULL,observed_at TEXT NOT NULL)")
            c.execute("INSERT INTO run_observations VALUES(?,?,?)", (rid, str(observation['source'])[:200], str(observation['observedAt'])[:100]))
        else:
            _insert(c, "user", text, at, rid, source, external_message_id, visible=source in {"qq", "wechat"} or audience().startswith("im:"))
        return True


def pi_revoked(run_id, conn=None) -> bool:
    """A forget revokes pending generation without erasing an already confirmed receipt."""
    if not run_id:
        return False
    if conn is None:
        with db._lock:
            return pi_revoked(run_id, db.conn())
    if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_harness_sessions'").fetchone():
        return False  # Old save or no Pi run yet.
    return bool(conn.execute("SELECT 1 FROM pi_harness_sessions WHERE run_id=? AND revoked=1", (run_id,)).fetchone())


def append_sentence(
    text: str, gen: int, at: str, *, run_id: str | None = None, visible: bool = False
) -> bool:
    with db.tx() as c:
        if (
            int(
                c.execute(
                    "SELECT generation FROM sessions WHERE id=?", (LIVE_ID,)
                ).fetchone()[0]
            )
            != gen
        ):
            return False
        run = _run(c, gen, at, run_id)
        if run is None or run["status"] not in {"processing", "generated"} or pi_revoked(run["id"], c):
            return False
        _insert(
            c,
            "assistant",
            text,
            at,
            run["id"],
            run["source"],
            run["external_message_id"],
            visible,
        )
        if visible:
            c.execute(
                "UPDATE messages SET visible=1,status='shown' WHERE run_id=? AND role='user'",
                (run["id"],),
            )
        return True


def append_opening(
    c: sqlite3.Connection, text: str, at: str, *, run_id: str, source: str = "meeting"
) -> str:
    gen = int(
        c.execute("SELECT generation FROM sessions WHERE id=?", (LIVE_ID,)).fetchone()[
            0
        ]
    )
    c.execute(
        "INSERT OR IGNORE INTO runs VALUES(?,?,?,?,NULL,'generated',?,?)",
        (run_id, gen, at, source, at, at),
    )
    return _insert(c, "assistant", text, at, run_id, source)


def _hide_unconfirmed_input(c: sqlite3.Connection, run_id: str, status: str) -> None:
    """An assistant rollback cannot withdraw the player's own display receipt."""
    c.execute(
        """UPDATE messages SET visible=0,status=?
           WHERE run_id=? AND role='user'
             AND NOT (source='meeting' AND visible=1 AND display_text IS NOT NULL AND display_text=text)""",
        (status, run_id),
    )


def _ack(c, run_id: str, seen: str, *, allow_shrink=False, apply_memory=True, platform=False) -> bool:
    rows = c.execute(
        "SELECT * FROM messages WHERE session_id=? AND run_id=? AND role='assistant' ORDER BY seq",
        (LIVE_ID, run_id),
    ).fetchall()
    full = "".join(r["text"] for r in rows)
    prior = "".join(
        (r["display_text"] if r["display_text"] is not None else r["text"])
        for r in rows
        if r["visible"]
    )
    if not full.startswith(seen) or (not allow_shrink and len(seen) < len(prior)):
        return False
    remaining = len(seen)
    confirmed = "accepted" if platform else "shown"
    for r in rows:
        shown = r["text"][:remaining]
        remaining = max(0, remaining - len(r["text"]))
        c.execute(
            "UPDATE messages SET visible=?,display_text=?,status=? WHERE event_id=?",
            (int(bool(shown)), shown, confirmed if shown else "generated", r["event_id"]),
        )
    if seen:
        c.execute(
            "UPDATE messages SET visible=1,status=? WHERE run_id=? AND role='user'",
            ("received" if platform else "delivered", run_id),
        )
    else:
        _hide_unconfirmed_input(c, run_id, "accepted")
    if seen and apply_memory:
        from .memory import apply_pending

        apply_pending(c, run_id)
    first_meeting.apply_displayed(c, run_id, allow_retired=allow_shrink)
    return True


def acknowledge(run_id: str | None, seen_text: str, gen: int, *, source: str | None = None) -> bool:
    if not run_id:
        return False
    with db.tx() as c:
        if (
            int(
                c.execute(
                    "SELECT generation FROM sessions WHERE id=?", (LIVE_ID,)
                ).fetchone()[0]
            )
            != gen
        ):
            return False
        run = c.execute(
            "SELECT * FROM runs WHERE id=? AND generation=?", (run_id, gen)
        ).fetchone()
        if run is None or run["status"] == "interrupted" or (source is not None and run["source"] != source):
            return False
        accepted = _ack(c, run_id, str(seen_text or ""))
        if accepted and run["status"] == "generated":
            full = "".join(
                r["text"]
                for r in c.execute(
                    "SELECT text FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq",
                    (run_id,),
                )
            )
            if full == seen_text:
                c.execute(
                    "UPDATE runs SET status='shown',updated_at=? WHERE id=?",
                    (now_iso(), run_id),
                )
        return accepted


def finish_turn(
    gen: int, at: str, status: str = "completed", *, run_id: str | None = None
) -> None:
    with db.tx() as c:
        run = _run(c, gen, at, run_id)
        if run is None or run["status"] == "interrupted":
            return
        count = c.execute(
            "SELECT COUNT(*) FROM messages WHERE run_id=? AND role='assistant'",
            (run["id"],),
        ).fetchone()[0]
        unseen = c.execute(
            "SELECT 1 FROM messages WHERE run_id=? AND role='assistant' AND (visible=0 OR (display_text IS NOT NULL AND display_text!=text)) LIMIT 1",
            (run["id"],),
        ).fetchone()
        result = ("generated" if unseen else "shown") if count else "failed"
        if status != "completed":
            result = status
        c.execute(
            "UPDATE runs SET status=?,updated_at=? WHERE id=?",
            (result, now_iso(), run["id"]),
        )


def latest_local_run(run_id: str) -> bool:
    """A late stop can still settle the same turn, never an older session."""
    rows = db.query("""SELECT id, generation, status FROM runs
        WHERE source='meeting' ORDER BY rowid DESC LIMIT 1""")
    return bool(rows and rows[0]["id"] == run_id and rows[0]["generation"] == generation()
                and rows[0]["status"] != "interrupted")


def settle_disconnected_reply(run_id: str, client_id: str, seen: str, *, playback=None) -> bool:
    """Record the last disconnected local turn without advancing a live phone generation."""
    with db.tx() as c:
        # The phone can acquire its ticket between local ticket retirement
        # and transport cleanup. The inbox still says processing in that gap.
        row = c.execute("""SELECT 1 FROM inbox
            WHERE source='meeting' AND account_id=? AND run_id=?
            AND status IN ('processing','interrupted')""", (client_id, run_id)).fetchone()
        if not row or not latest_local_run(run_id) or pi_revoked(run_id, c):
            return False
        # The stream has ended. Only accept a prefix of the stored response.
        if not _ack(c, run_id, seen):
            return False
        reply_playback.record(c, run_id, playback)
        c.execute("UPDATE runs SET status='interrupted',updated_at=? WHERE id=?", (now_iso(), run_id))
        return True


def discard_unanswered_turn(gen: int, at: str) -> None:
    with db.tx() as c:
        run = _run(c, gen, at)
        if run is None or run["status"] == "interrupted":
            return
        if not c.execute(
            "SELECT 1 FROM messages WHERE run_id=? AND role='assistant'", (run["id"],)
        ).fetchone():
            if run["source"] in {"qq", "wechat"} or audience().startswith("im:"):
                c.execute(
                    "UPDATE messages SET visible=1,status='received' WHERE run_id=? AND role='user'",
                    (run["id"],),
                )
            else:
                _hide_unconfirmed_input(c, run["id"], "failed")
            c.execute(
                "UPDATE runs SET status='failed',updated_at=? WHERE id=?",
                (now_iso(), run["id"]),
            )


def run_event_ids(gen: int, at: str) -> list[str]:
    rid = current_run(gen, at)
    if not rid:
        return []
    _ensure_scope()
    origins = db.query("SELECT origin_run_id FROM run_retries WHERE run_id=?", (rid,))
    origin = origins[0]["origin_run_id"] if origins else rid
    return [str(r["event_id"]) for r in db.query("SELECT event_id FROM messages WHERE run_id=? OR (run_id=? AND role='user')", (rid, origin))]


def interrupt_turn(user: str, assistant: str, *, run_id: str | None = None, playback=None) -> None:
    user, assistant = str(user or ""), str(assistant or "")
    with db.tx() as c:
        gen = int(
            c.execute(
                "SELECT generation FROM sessions WHERE id=?", (LIVE_ID,)
            ).fetchone()[0]
        )
        c.execute("UPDATE sessions SET generation=generation+1 WHERE id=?", (LIVE_ID,))
        if run_id:
            run = c.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
        else:
            run = c.execute(
                "SELECT r.* FROM runs r JOIN messages m ON m.run_id=r.id WHERE m.role='user' AND m.session_id=? ORDER BY m.seq DESC LIMIT 1",
                (LIVE_ID,),
            ).fetchone()
            if (
                run
                and not c.execute(
                    "SELECT 1 FROM messages WHERE run_id=? AND role='user' AND text=?",
                    (run["id"], user),
                ).fetchone()
            ):
                run = None
        if run:
            if assistant:
                rows = c.execute(
                    "SELECT text FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq",
                    (run["id"],),
                ).fetchall()
                full = "".join(r["text"] for r in rows)
                if not full and assistant:
                    _insert(
                        c, "assistant", assistant, run["at"], run["id"], run["source"]
                    )
            if _ack(c, run["id"], assistant, allow_shrink=True) and run_id and run["generation"] == gen:
                reply_playback.record(c, run_id, playback)
            c.execute(
                "UPDATE runs SET status='interrupted',updated_at=? WHERE id=?",
                (now_iso(), run["id"]),
            )
        elif user and assistant:
            rid = db.new_id(32)
            at = now_iso()
            c.execute(
                "INSERT INTO runs VALUES(?,?,?,'meeting',NULL,'interrupted',?,?)",
                (rid, gen, at, at, at),
            )
            _insert(c, "user", user, at, rid, visible=True)
            _insert(c, "assistant", assistant, at, rid, visible=True)


def _messages_of(c, sid):
    with db._lock:
        rows = c.execute(
            "SELECT * FROM messages WHERE session_id=? AND visible=1 ORDER BY seq",
            (sid,),
        ).fetchall()
    return message_display.project(rows)


def _entry(c, r) -> CheckpointDetail:
    return {
        "id": r["id"],
        "slot": r["slot"],
        "auto": bool(r["auto"]),
        "title": r["title"],
        "summary": r["summary"],
        "createdAt": r["created_at"],
        "updatedAt": r["updated_at"],
        "messages": _messages_of(c, r["id"]),
    }


def meta(entry) -> CheckpointMeta:
    return {
        k: entry[k] for k in ("id", "slot", "auto", "title", "createdAt", "updatedAt")
    } | {
        "preview": entry["messages"][-1]["text"][:PREVIEW_LEN]
        if entry["messages"]
        else ""
    }


def list_checkpoints() -> list[CheckpointMeta]:
    with db.tx() as c:
        return [
            meta(_entry(c, r))
            for r in c.execute(
                "SELECT * FROM sessions WHERE id!=? ORDER BY auto DESC,slot", (LIVE_ID,)
            ).fetchall()
        ]


def get_checkpoint(sid: str) -> CheckpointDetail:
    with db.tx() as c:
        r = c.execute(
            "SELECT * FROM sessions WHERE id!=? AND id=?", (LIVE_ID, sid)
        ).fetchone()
        if r is None:
            raise CheckpointError("Legacy archive not found", "not_found")
        return _entry(c, r)


def _gone(*args, **kwargs):
    raise CheckpointError(
        "Multiple save slots were retired. Your continuous history is saved automatically; use full-profile backup for recovery."
    )


create_checkpoint = overwrite_checkpoint = delete_checkpoint = load_checkpoint = (
    save_auto
) = new_session = _gone


def event_metadata(gen: int, at: str, *, run_id: str | None = None) -> dict[str, Any]:
    rid = run_id or current_run(gen, at)
    rows = db.query(
        "SELECT role,event_id,seq FROM messages WHERE run_id=? ORDER BY seq", (rid,)
    )
    result = {"runId": rid}
    for r in rows:
        if r["role"] == "user" and "userEventId" not in result:
            result.update(userEventId=r["event_id"], userSeq=int(r["seq"]))
        elif r["role"] == "assistant":
            result.update(eventId=r["event_id"], seq=int(r["seq"]))
    return result


def generated_reply(run_id: str) -> str:
    """Full immutable reply, used to validate a completed presentation ACK."""
    return "".join(r["text"] for r in db.query("SELECT text FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq", (run_id,)))


def record_external_reply(c, row, payload) -> bool:
    """Project a receipt in the same transaction as its outbox transition."""
    run_id = row["run_id"]
    run = c.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone()
    if run is None or payload.get("method") != "channels.send":
        return False
    if run["source"] in {"qq", "wechat"}:
        if (payload.get("pluginId", "momo-" + run["source"]) != "momo-" + run["source"]
                or payload.get("source", run["source"]) != run["source"] or "deliveryId" in payload):
            return False
    else:
        if run["source"] in im_identity.RESERVED or not payload.get("deliveryId"):
            return False
        incoming = c.execute("SELECT * FROM inbox WHERE run_id=?", (run_id,)).fetchone()
        event = im_identity.stored_event(incoming)
        if not event or event.source != run["source"] or not im_identity.matches_route(payload, event):
            return False
        if not c.execute("SELECT 1 FROM run_audiences WHERE run_id=? AND audience=?",
                         (run_id, incoming["audience"])).fetchone():
            return False
        if (payload.get("segment", {}).get("id") != payload["deliveryId"]
                or payload["segment"].get("generation") != run["generation"]):
            return False
    messages = c.execute(
        "SELECT text,display_text,visible FROM messages WHERE run_id=? AND role='assistant' ORDER BY seq",
        (run_id,),
    ).fetchall()
    full = "".join(m["text"] for m in messages)
    segment = payload.get("segment")
    if segment is None:
        if payload.get("textHash") != hashlib.sha256(full.encode()).hexdigest():
            return False
        end = len(full)
    else:
        incoming = c.execute("SELECT account_id,peer_id,self_id FROM inbox WHERE run_id=?", (run_id,)).fetchone()
        if incoming is None or any(incoming[key] != payload.get(field) for key, field in (
            ("account_id", "accountId"), ("peer_id", "peerId"), ("self_id", "selfId"),
        )):
            return False
        start, end = segment["start"], segment["end"]
        text = full[start:end].strip()
        if not (0 <= start < end <= len(full) and text and text == segment["text"]):
            return False
        if payload.get("textHash") != hashlib.sha256(text.encode()).hexdigest():
            return False
        prior = sum(len(m["display_text"] if m["display_text"] is not None else m["text"])
                    for m in messages if m["visible"])
        if end <= prior:
            return True
        if start != prior:
            return False
    complete = end == len(full)
    platform = "deliveryId" in payload
    if not _ack(c, run_id, full[:end], apply_memory=complete, platform=platform):
        return False
    if complete:
        c.execute("UPDATE runs SET status=?,updated_at=? WHERE id=?",
                  ("accepted" if platform else "shown", now_iso(), run_id))
    return True


def acknowledge_external(run_id: str, text: str, command_id: str) -> bool:
    """Legacy full-reply ACK, including records written before segmented delivery."""
    with db.tx() as c:
        row = c.execute("SELECT * FROM outbox WHERE command_id=? AND run_id=?", (command_id, run_id)).fetchone()
        if row is None or row["status"] not in {"completed", "delivered"}:
            return False
        payload = json.loads(row["payload"])
        if payload.get("segment") is not None or payload.get("textHash") != hashlib.sha256(text.encode()).hexdigest():
            return False
        return record_external_reply(c, row, payload)


def replay_text(run_id: str, event_id: str) -> str | None:
    """Only a visible local assistant turn may acquire the speech player.

    A pre-continuous-life import synthesizes a 'legacy' run for its original
    local messages. A conflicting origin anywhere in the turn fails closed.
    """
    _ensure_scope()
    with db._lock:
        conn = db.conn()
        if conn.execute("SELECT 1 FROM sqlite_master WHERE name='inbox'").fetchone() and conn.execute(
            "SELECT 1 FROM inbox WHERE run_id=? AND source IS NOT 'meeting' LIMIT 1", (run_id,),
        ).fetchone():
            return None
        row = conn.execute("""
            SELECT m.session_id,m.seq,coalesce(m.display_text,m.text) AS spoken FROM messages m
            LEFT JOIN runs r ON r.id=m.run_id
            LEFT JOIN run_audiences a ON a.run_id=m.run_id
            WHERE m.event_id=? AND m.run_id=? AND m.role='assistant' AND m.visible=1
              AND m.source='meeting' AND (r.source IN ('meeting','legacy') OR (m.session_id!=? AND r.id IS NULL))
              AND r.external_message_id IS NULL AND coalesce(a.audience,'owner')='owner'
              AND NOT EXISTS (SELECT 1 FROM messages other WHERE other.run_id=m.run_id
                    AND (other.source IS NOT 'meeting' OR other.external_message_id IS NOT NULL))
        """, (event_id, run_id, LIVE_ID)).fetchone()
        if row and row["session_id"] != LIVE_ID:
            # Migrated read-only slots have no runs table entry. Match the
            # conversion's event and turn keys, never just a missing source.
            session = row["session_id"]
            first = conn.execute("SELECT min(seq) FROM messages WHERE session_id=? AND run_id=?",
                                 (session, run_id)).fetchone()[0]
            if (event_id != db.legacy_message_id(session, row["seq"])
                    or run_id != db.legacy_message_id(session, first, turn=True)):
                return None
    return row["spoken"] if row else None
