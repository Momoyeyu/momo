"""长期记忆服务：四个操作的编排，机制全部沉在别处。

    add_memory      校验 → 去重 → 写入
    search_memories 候选集 → 语义召回（embedding 不可用则词面降级）
    update_memory   校验 → 存在性 → 去重 → 改写内容（旧向量失效）
    delete_memory   删行（连同向量行）

机制层：
    models/memories.py   memories 表 SQL
    models/vectors.py    memory_vec（sqlite-vec）读写
    core/embed.py        embedding 调用
    core/text.py         归一化与 bigram Jaccard

pin 拦截（工具不可改/删初始记忆）不在这里 —— 见 services/capability.py。
"""

from __future__ import annotations

from typing import Any
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from concurrent.futures import ThreadPoolExecutor, Future

from ..core import embed
from ..core.text import bigrams, jaccard, normalize
from ..core import db, memory_view
from ..models import Memory, MemoryRef
from ..models import memories, vectors

MAX_CONTENT_LEN = 500
DUP_JACCARD = 0.85
COARSE_TOP = 15
FINAL_TOP = 5
# Distances for the bundled E5 model. Pins can break a near tie or fill
# one marginal slot. The first four stay relevant even with many pins.
PIN_TIE = 0.001
PIN_MARGIN = 0.015


class MemoryError(Exception):
    """记忆操作失败。kind: invalid(校验) / duplicate(去重) / not_found。

    不直接向用户抛：agent 捕获后作为 tool result 文本回给模型，
    REST 层按 kind 映射状态码。
    """

    def __init__(self, message: str, kind: str = "invalid") -> None:
        super().__init__(message)
        self.kind = kind


_audience: ContextVar[str] = ContextVar("memory_audience", default="owner")
_pin_search: ContextVar[PinSearch | None] = ContextVar("pin_search", default=None)


class PinSearch:
    """One retrieval receipt for local dialogue. Keep record IDs inside the service."""

    def __init__(self):
        self._hit: str | None = None
        self._reported = False

    @contextmanager
    def observe(self):
        # A streaming response may change contexts between two next() calls.
        token = _pin_search.set(self)
        try:
            yield
        finally:
            _pin_search.reset(token)

    def note(self, mem_id: str) -> None:
        if not self._reported:
            self._hit = mem_id

    def consume(self) -> bool:
        hit, self._hit = self._hit, None
        if hit is None or not is_pinned(hit):
            return False
        self._reported = True
        return True


@contextmanager
def audience_scope(audience="owner"):
    token = _audience.set(str(audience or "owner"))
    try:
        yield
    finally:
        _audience.reset(token)


def _audience_rows(pinned=None):
    return memories.all_rows(pinned, audience=_audience.get())


_OWNED_MEMORY = f"""SELECT 1 FROM memories m LEFT JOIN memory_audiences a ON a.memory_id=m.id
    WHERE m.id=? AND coalesce(a.audience,'owner')=? AND {memory_view.BOUND_SQL}"""


def _require_audience(mem_id):
    if not db.query(_OWNED_MEMORY, (mem_id, _audience.get())):
        raise MemoryError("记忆不存在", kind="not_found")


_sources: ContextVar[tuple[str, ...]] = ContextVar("memory_sources", default=())
_source_generation: ContextVar[int | None] = ContextVar(
    "memory_source_generation", default=None
)


@contextmanager
def source_scope(event_ids, generation=None):
    """Bind provenance to one execution, never a process-global current user."""
    token = _sources.set(tuple(dict.fromkeys(str(x) for x in event_ids if x)))
    gen_token = _source_generation.set(generation)
    try:
        yield
    finally:
        _sources.reset(token)
        _source_generation.reset(gen_token)


def _check_generation(conn):
    expected = _source_generation.get()
    if expected is not None:
        current = conn.execute(
            "SELECT generation FROM sessions WHERE id='live'"
        ).fetchone()
        if current is None or int(current["generation"]) != expected:
            raise MemoryError(
                "The source run was cancelled or restored; memory write rejected",
                kind="stale",
            )


def _check_sources(conn, ids):
    _check_generation(conn)
    if any(
        conn.execute(
            "SELECT 1 FROM suppressed_sources WHERE event_id=?", (eid,)
        ).fetchone()
        for eid in ids
    ):
        raise MemoryError(
            "This source was forgotten; provide a new conversation source to relearn it",
            kind="forgotten",
        )
    for eid in ids:
        if not conn.execute(f"""
            SELECT 1 FROM messages e LEFT JOIN run_audiences ra ON ra.run_id=e.run_id
            WHERE e.event_id=? AND e.session_id='live' AND {memory_view.EVENT_AUDIENCE}=?
        """, (eid, _audience.get())).fetchone():
            raise MemoryError("Memory source is not in this conversation", kind="invalid")


def _ensure_run_audiences(conn):
    conn.execute("CREATE TABLE IF NOT EXISTS run_audiences(run_id TEXT PRIMARY KEY,audience TEXT NOT NULL)")


def _suppress_memory_sources(conn, mem_id, protected=()):
    # Working transcripts may contain copies of recalled facts in tool outputs.
    # They are private scratch for one run; the canonical, source-filtered event
    # ledger remains available for the next turn. Invalidate any pending writer
    # in the same transaction as revoking the old memory sources.
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_harness_sessions'").fetchone():
        conn.execute("""
            DELETE FROM pi_harness_entries WHERE run_id IN
              (SELECT run_id FROM pi_harness_sessions WHERE audience=? AND revoked=0)
        """, (_audience.get(),))
        conn.execute("""
            UPDATE pi_harness_sessions SET revoked=1, leaf_id=NULL, revision=revision+1
            WHERE audience=? AND revoked=0
        """, (_audience.get(),))
    # Legacy/manual memories have no proven origin. Suppress only this
    # audience's existing transcript; another contact's data is independent.
    _ensure_run_audiences(conn)
    query = f"""SELECT e.event_id FROM messages e LEFT JOIN run_audiences ra ON ra.run_id=e.run_id
        WHERE e.session_id='live' AND {memory_view.EVENT_AUDIENCE}=:audience"""
    if conn.execute("SELECT 1 FROM memory_sources WHERE memory_id=?", (mem_id,)).fetchone():
        query += " AND e.event_id IN (SELECT event_id FROM memory_sources WHERE memory_id=:memory)"
    for (eid,) in conn.execute(query, {"audience": _audience.get(), "memory": mem_id}):
        if eid in protected:
            continue
        conn.execute(
            "INSERT OR IGNORE INTO suppressed_sources(event_id,forgotten_at) VALUES(?,?)",
            (eid, db.now_iso()),
        )
    if _audience.get() == "owner":
        conn.execute("UPDATE sessions SET summary='',summary_cursor=-1,summary_version=summary_version+1 WHERE id='live'")
    else:
        conn.execute("CREATE TABLE IF NOT EXISTS audience_summaries(audience TEXT PRIMARY KEY,summary TEXT NOT NULL DEFAULT '',cursor INTEGER NOT NULL DEFAULT -1,version INTEGER NOT NULL DEFAULT 0)")
        conn.execute("UPDATE audience_summaries SET summary='',cursor=-1,version=version+1 WHERE audience=?", (_audience.get(),))


def _replace_sources(conn, mem_id, event_ids):
    conn.execute("DELETE FROM memory_sources WHERE memory_id=?", (mem_id,))
    for eid in event_ids:
        conn.execute(
            "INSERT OR IGNORE INTO memory_sources(memory_id,event_id) VALUES(?,?)",
            (mem_id, eid),
        )


def _cancel_stale_prompt_on_manual_edit(conn):
    if not _sources.get() and _source_generation.get() is None:
        conn.execute("UPDATE sessions SET generation=generation+1 WHERE id='live'")


def _stage_pending(conn, operation, mem_id, content=None, pinned=None):
    ids = _sources.get()
    if not ids:
        return False
    rows = [
        conn.execute(
            "SELECT run_id,visible FROM messages WHERE event_id=?", (eid,)
        ).fetchone()
        for eid in ids
    ]
    if any(r and r["visible"] for r in rows):
        return False
    run_id = next((r["run_id"] for r in rows if r), None)
    if run_id is None:
        raise MemoryError("Memory source is not a recorded event", kind="invalid")
    gen = int(
        conn.execute("SELECT generation FROM sessions WHERE id='live'").fetchone()[0]
    )
    conn.execute(
        "INSERT OR REPLACE INTO pending_memory_mutations(run_id,memory_id,operation,content,pinned,generation) VALUES(?,?,?,?,?,?)",
        (run_id, mem_id, operation, content, pinned, gen),
    )
    return True


def _pending_audience(conn, run_id: str) -> str | None:
    """Resolve the recorded turn, even when a receipt arrives on another thread."""
    _ensure_run_audiences(conn)
    run = conn.execute("""
        SELECT r.source, a.audience FROM runs r LEFT JOIN run_audiences a ON a.run_id=r.id
        WHERE r.id=? AND r.generation=(SELECT generation FROM sessions WHERE id='live')
    """, (run_id,)).fetchone()
    if run is None:
        return None

    audience = run["audience"]
    # The inbox is lazy and may be absent in a local-only or pre-IM save.
    if conn.execute("SELECT 1 FROM pragma_table_info('inbox') WHERE name='audience'").fetchone():
        bindings = conn.execute("SELECT source,audience FROM inbox WHERE run_id=? LIMIT 2", (run_id,)).fetchall()
        if bindings:
            if len(bindings) != 1 or bindings[0]["source"] != run["source"]:
                return None
            bound = bindings[0]["audience"]
            if not isinstance(bound, str) or not bound.strip() or (audience is not None and audience != bound):
                return None
            if audience is None:
                # Preserve the recovered legacy binding for subsequent forgets.
                conn.execute("INSERT INTO run_audiences VALUES(?,?)", (run_id, bound))
            audience = bound
    if run["source"] in {"meeting", "legacy"}:
        return "owner" if audience in {None, "owner"} else None
    if audience == "owner" and run["source"] not in {"qq", "wechat", "virtual"}:
        return None
    return audience if isinstance(audience, str) and audience.strip() else None


def apply_pending(conn, run_id):
    """Apply confirmed mutations in the same SQLite transaction as the receipt."""
    items = conn.execute("""
        SELECT p.*, s.generation AS current_generation
        FROM pending_memory_mutations p
        JOIN sessions s ON s.id='live'
        WHERE p.run_id=? AND p.status='pending'
    """, (run_id,)).fetchall()
    if not items:
        return
    audience = _pending_audience(conn, run_id)
    fresh = [row[0] for row in conn.execute("SELECT event_id FROM messages WHERE run_id=?", (run_id,))]
    for item in items:
        mem_id, operation = item["memory_id"], item["operation"]
        status = "cancelled"
        if (
            audience is not None
            and item["generation"] == item["current_generation"]
            and operation in {"update", "delete", "pin"}
            and conn.execute(_OWNED_MEMORY, (mem_id, audience)).fetchone()
        ):
            with audience_scope(audience):
                if operation in {"update", "delete"}:
                    _suppress_memory_sources(conn, mem_id, protected=fresh if operation == "update" else ())
                    vectors.drop(conn, mem_id)
                if operation == "update":
                    memories.set_content(conn, mem_id, item["content"])
                    _replace_sources(conn, mem_id, fresh)
                elif operation == "delete":
                    memories.delete(conn, mem_id)
                else:
                    memories.set_pinned(conn, mem_id, bool(item["pinned"]))
            status = "applied"
        conn.execute(
            "UPDATE pending_memory_mutations SET status=? WHERE run_id=? AND memory_id=?",
            (status, run_id, mem_id),
        )


# ==================== 对外操作 ====================


def add_memory(content: str, pinned: bool = False) -> Memory:
    """新增记忆（pinned=True 即初始记忆）；校验/去重失败抛 MemoryError。"""
    content = validate(content)
    reject_duplicate(content)
    mem: Memory = {
        "id": db.new_id(),
        "content": content,
        "createdAt": db.now_iso(),
        "pinned": pinned,
    }
    with db.tx() as conn:
        _check_sources(conn, _sources.get())
        memories.insert(conn, mem)
        conn.execute("INSERT INTO memory_audiences VALUES(?,?)", (mem["id"], _audience.get()))
        for eid in _sources.get():
            conn.execute(
                "INSERT INTO memory_sources(memory_id,event_id) VALUES(?,?)",
                (mem["id"], eid),
            )
    schedule_index()
    return mem


def search_memories(query: str) -> list[MemoryRef]:
    """RAG 召回 top-5（pin 与普通记忆合并排序）。

    embedding 可用 → 语义召回；不可用 → 词面匹配。
    注意 `is not None` 判断：语义分支返回空列表是**有效结果**，不再降级。
    """
    query = (query or "").strip()
    audience = _audience.get()
    if not query:
        return []
    connection = db.conn()
    if not memories.has_visible(audience):
        return []
    # Inference may overlap an edit, a restore, or an audience change. Take
    # the candidate snapshot afterwards, also on the lexical fallback path.
    query_vec = embed.embed(query, {**embedding_config(), "interactive": True})
    with db._lock:
        if db._conn is not connection:
            return []
        hits = _neighbours(query_vec, audience)
        candidates = (
            _audience_rows() if hits is None
            else memories.visible_subset(audience, [mid for mid, _ in hits])
        )
    if hits is None:
        # Never enter the scheduler while holding the database lock.
        schedule_index()
        results = lexical_rank(query, candidates)
    else:
        results = rank_neighbours(hits, candidates)
    receipt = _pin_search.get()
    if receipt is not None and results and _audience.get() == "owner":
        # Only the top match counts. A pin merely present in the prompt
        # or among loose neighbours says nothing about the current search.
        first = results[0]["id"]
        if any(m["id"] == first and m["pinned"] for m in candidates):
            receipt.note(first)
    return results


def update_memory(mem_id: str, content: str) -> Memory:
    """原地编辑（保留 id/createdAt）；旧向量删除，召回时懒算补回。"""
    content = validate(content)
    require(mem_id)
    reject_duplicate(content, exclude_id=mem_id)
    with db.tx() as conn:
        _check_sources(conn, _sources.get())
        if _stage_pending(conn, "update", mem_id, content=content):
            return {**memories.row_in(conn, mem_id), "content": content}
        _suppress_memory_sources(conn, mem_id, protected=_sources.get())
        memories.set_content(conn, mem_id, content)
        _replace_sources(conn, mem_id, _sources.get())
        _cancel_stale_prompt_on_manual_edit(conn)
        vectors.drop(conn, mem_id)
    schedule_index()
    updated = memories.row_by_id(mem_id)
    if updated is None:
        raise MemoryError("记忆不存在", kind="not_found")
    return updated


def delete_memory(mem_id: str) -> Memory:
    """删除一条记忆（REST/存储层不区分 pin；能力层另行拦截 pin）。"""
    _require_audience(mem_id)
    with db.tx() as conn:
        _check_sources(conn, _sources.get())
        row = memories.row_in(conn, mem_id)
        if row is None:
            raise MemoryError("记忆不存在或不可删除", kind="not_found")
        if _stage_pending(conn, "delete", mem_id):
            return row
        _suppress_memory_sources(conn, mem_id)
        _cancel_stale_prompt_on_manual_edit(conn)
        memories.delete(conn, mem_id)
        vectors.drop(conn, mem_id)
    return row


def set_pinned(mem_id: str, pinned: bool) -> Memory:
    """切换 pinned 标记（内容不变，无需重算向量）。"""
    require(mem_id)
    with db.tx() as conn:
        _check_sources(conn, _sources.get())
        if _stage_pending(conn, "pin", mem_id, pinned=int(pinned)):
            return {**memories.row_in(conn, mem_id), "pinned": pinned}
        memories.set_pinned(conn, mem_id, pinned)
    updated = memories.row_by_id(mem_id)
    if updated is None:
        raise MemoryError("记忆不存在", kind="not_found")
    return updated


# ==================== 查询辅助 ====================


def list_memories(pinned: bool | None = None) -> list[Memory]:
    """记忆列表；pinned 过滤（None = 全部）。pin 的 id 也是真实行 id。"""
    return _audience_rows(pinned)


def pins() -> list[str]:
    """初始记忆文本列表（prompt 注入用）。"""
    return [m["content"] for m in _audience_rows(pinned=True)]


def is_pinned(mem_id: str) -> bool:
    try:
        _require_audience(mem_id)
    except MemoryError:
        return False
    row = memories.row_by_id(mem_id)
    return bool(row and row["pinned"])


# ==================== 业务规则 ====================


def validate(content: str) -> str:
    """校验并规范化内容；不合法抛 invalid。"""
    text = (content or "").strip()
    if not text:
        raise MemoryError("记忆内容为空，未添加")
    if len(text) > MAX_CONTENT_LEN:
        raise MemoryError(f"记忆超过 {MAX_CONTENT_LEN} 字上限，未添加")
    return text


def require(mem_id: str) -> None:
    """记忆必须属于当前受众，否则与不存在相同。"""
    _require_audience(mem_id)
    if not memories.exists(mem_id):
        raise MemoryError("记忆不存在", kind="not_found")


def reject_duplicate(content: str, exclude_id: str | None = None) -> None:
    """与已有记忆（候选含 pin 行）重复则抛 duplicate。

    判重口径：归一化全等，或 bigram Jaccard > DUP_JACCARD。
    设计约定把冲突条目的 id 一并回给模型，下一轮可直接 update 修正。
    """
    normalized = normalize(content)
    grams = bigrams(content)
    candidates = _audience_rows()
    known = {m["id"] for m in candidates}
    for eid in _sources.get():
        for r in db.query(
            f"""SELECT m.* FROM memories m JOIN memory_sources ms ON ms.memory_id=m.id
               LEFT JOIN memory_audiences a ON a.memory_id=m.id
               WHERE ms.event_id=? AND coalesce(a.audience,'owner')=? AND {memory_view.BOUND_SQL}""",
            (eid, _audience.get()),
        ):
            if r["id"] not in known:
                candidates.append(
                    {
                        "id": r["id"],
                        "content": r["content"],
                        "createdAt": r["created_at"],
                        "pinned": bool(r["pinned"]),
                    }
                )
                known.add(r["id"])
    for mem in candidates:
        if mem["id"] == exclude_id:
            continue
        same = normalize(mem["content"]) == normalized
        similar = bool(grams) and jaccard(grams, bigrams(mem["content"])) > DUP_JACCARD
        if same or similar:
            raise MemoryError(
                f"与已有记忆重复：id={mem['id']} content={mem['content']}",
                kind="duplicate",
            )


# ==================== 召回 ====================


def embedding_config() -> dict[str, Any]:
    """Local bundled inference, independent of legacy remote configuration."""
    return {"kind": "local"}


def _neighbours(query_vec, audience: str) -> list[tuple[str, float]] | None:
    """Call under the same database lock as the visible candidate snapshot."""
    if query_vec is None:
        return None
    try:
        if not vectors.ensure(len(query_vec), embed.MODEL_ID) or vectors.missing(1, audience=audience):
            return None
        return vectors.knn(query_vec, COARSE_TOP, audience=audience)
    except Exception:
        # Missing extension or unreadable index: lexical recall remains usable.
        return None


def rank_neighbours(hits: list[tuple[str, float]], candidates: list[Memory]) -> list[MemoryRef]:
    """Rank by cosine distance. Recency breaks ties without a growing age penalty."""
    facts = {m["id"]: m for m in candidates}
    order = {mid: i for i, mid in enumerate(facts)}
    ranked = sorted(
        (distance - (PIN_TIE if facts[mid]["pinned"] else 0), -order[mid], mid)
        for mid, distance in hits if mid in facts
    )
    top = ranked[:FINAL_TOP]
    if top and not any(facts[mid]["pinned"] for _, _, mid in top):
        # A strongly related pin just outside the shortlist can replace the
        # weakest result only. Do not promote it to the top or mark a bookmark.
        for item in ranked[FINAL_TOP:]:
            distance, _, mid = item
            if distance + PIN_TIE > top[-1][0] + PIN_MARGIN:
                break
            if facts[mid]["pinned"]:
                top[-1] = item
                break
    return [{"id": mid, "content": facts[mid]["content"]} for _, _, mid in top]


def lexical_rank(query: str, candidates: list[Memory]) -> list[MemoryRef]:
    """词面降级：bigram Jaccard > 0，按 (分数, 候选序) 降序取 top-5。"""
    grams = bigrams(query)
    scored = [
        (jaccard(grams, bigrams(m["content"])), i, m) for i, m in enumerate(candidates)
    ]
    top = sorted(
        (s for s in scored if s[0] > 0),
        key=lambda x: (x[0], x[1]),
        reverse=True,
    )[:FINAL_TOP]
    return [{"id": m["id"], "content": m["content"]} for _, _, m in top]


# A single worker, bounded batches, and a bounded ORT thread pool.
_index_lock = threading.Lock()
_executor: ThreadPoolExecutor | None = None
_future: Future | None = None
_index_error: str | None = None
_stopping = False
_index_requested = threading.Event()


_requested_connection = None


def _submit_index_locked(connection) -> Future:
    """Caller owns only _index_lock; this helper never acquires a DB lock."""
    global _executor, _future
    if _executor is None:
        _executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="memory-index")
    _index_requested.clear()
    _future = _executor.submit(rebuild_index, connection)
    return _future


def _index_finished(future: Future) -> None:
    # Preserve requests arriving after the last empty-batch read, including a
    # request for a replacement DB. Never open a connection from a late callback.
    with _index_lock:
        if (
            future is not _future
            or _stopping
            or not _index_requested.is_set()
            or _requested_connection is not db._conn
        ):
            return
        try:
            replacement = _submit_index_locked(_requested_connection)
        except RuntimeError:
            return  # Executor/interpreter shutdown has already started.
    replacement.add_done_callback(_index_finished)


def schedule_index() -> None:
    global _requested_connection
    # db.conn takes db._lock: acquire it before entering the scheduler lock and
    # release it first. No scheduler path waits for the DB while owning its lock.
    connection = db.conn()
    with _index_lock:
        if _stopping or connection is not db._conn:
            return
        _requested_connection = connection
        _index_requested.set()
        if _future is not None and not _future.done():
            return
        future = _submit_index_locked(connection)
    future.add_done_callback(_index_finished)


def shutdown_index() -> None:
    global _executor, _future, _stopping, _requested_connection
    with _index_lock:
        _stopping = True
        executor, _executor = _executor, None
    if executor is not None:
        executor.shutdown(wait=True, cancel_futures=True)
    with _index_lock:
        _future = None
        _requested_connection = None
        _index_requested.clear()
        _stopping = False


def rebuild_index(connection=None) -> None:
    """Recover in batches; commit only if source text and generation still match.

    Connection identity prevents jobs for a closed database from targeting its
    replacement. Inference always runs outside the DB lock and transaction.
    """
    global _index_error
    connection = connection if connection is not None else db.conn()
    try:
        with db._lock:
            if db._conn is not connection:
                return
            old_dim = (
                vectors.dim()
                if db.meta_get("vec_namespace") == embed.MODEL_ID
                else None
            )
            if not vectors.ensure(old_dim or embed.DIMENSION, embed.MODEL_ID):
                _index_error = "SQLite vector extension unavailable"
                return
        while not _stopping:
            with db._lock:
                if db._conn is not connection:
                    return
                batch = vectors.missing(16)
                generation = db.meta_get("vec_generation")
            if not batch:
                _index_error = None
                return
            progress = False
            for mem in batch:
                if _stopping:
                    return
                vec = embed.embed(mem["content"], {"kind": "local", "role": "passage"})
                if vec is None:
                    _index_error = (
                        "Local embedding unavailable; lexical recall remains active"
                    )
                    return
                with db._lock:
                    if (
                        db._conn is not connection
                        or db.meta_get("vec_generation") != generation
                    ):
                        return
                    if len(vec) != vectors.dim():
                        if not vectors.ensure(len(vec), embed.MODEL_ID):
                            return
                        generation = db.meta_get("vec_generation")
                    with db.tx() as conn:
                        progress |= vectors.put_current(
                            conn, mem["id"], mem["content"], vec, generation
                        )
            if not progress:
                return
    except Exception as exc:
        _index_error = f"{type(exc).__name__}: {exc}"


def index_status() -> dict[str, Any]:
    """Read-only inspection; no model load or job scheduling."""
    total = len(memories.all_rows())
    indexed = 0
    namespace = db.meta_get("vec_namespace")
    try:
        if namespace == embed.MODEL_ID and vectors.dim():
            indexed = int(
                db.query(
                    "SELECT COUNT(*) AS n FROM memories m "
                    "JOIN memory_vec_sources s ON m.id=s.id AND m.content=s.content "
                    "JOIN memory_vec v ON m.id=v.id"
                )[0]["n"]
            )
    except Exception:
        pass
    active = _future is not None and not _future.done()
    status = (
        "indexing"
        if active
        else (
            "degraded" if _index_error else ("ready" if indexed == total else "pending")
        )
    )
    return {
        "state": status,
        "indexed": indexed,
        "total": total,
        "namespace": namespace,
        "error": _index_error,
    }
