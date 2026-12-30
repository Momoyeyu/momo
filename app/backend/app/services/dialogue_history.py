"""Bounded, read-only transcript lookup for the currently admitted dialogue."""
import json
from contextlib import contextmanager

from ..core import db
from . import checkpoint, dialogue_input, im_identity, intro, qq_forwards, vision
from .run_context import current_run
from .social import social, SocialError

MAX_LIMIT = 12
MAX_QUERY = 160
EXCERPT = 768
MAX_PAGE_BYTES = 6144
MAX_CURSOR = 2**63 - 1


def read(args):
    query = args.get("query", "")
    limit = args.get("limit", 6)
    before = args.get("beforeSeq", MAX_CURSOR)
    if (set(args) - {"query", "limit", "beforeSeq"} or not isinstance(query, str)
        or len(query) > MAX_QUERY or type(limit) is not int or not 1 <= limit <= MAX_LIMIT
        or type(before) is not int or not 0 <= before <= MAX_CURSOR):
        return {"error": "Invalid history query, limit or beforeSeq."}

    try:
        with _scope() as params:
            params.update(query=query.strip(), limit=limit + 1, before=before)
            return _page(params)
    except (ValueError, SocialError):
        return {"error": "History unavailable in this conversation."}


@contextmanager
def _scope():
    from .coordinator import runtime

    run_id = current_run.get()
    if not run_id or not runtime.valid_run(run_id) or intro.restricted():
        raise ValueError("No active run")
    live = db.query("""SELECT r.rowid AS ordinal, r.source FROM runs r
        JOIN run_audiences a ON a.run_id=r.id
        JOIN sessions session ON session.id=? AND session.generation=r.generation
        WHERE r.id=? AND a.audience=? AND r.status='processing'""",
        (db.LIVE_ID, run_id, checkpoint.audience()))
    if not live:
        raise ValueError("No current dialogue")

    params = {"session": db.LIVE_ID, "audience": checkpoint.audience(), "run": run_id,
              "ordinal": live[0]["ordinal"], "source": live[0]["source"]}
    if params["source"] == "meeting":
        if params["audience"] != "owner":
            raise ValueError("Invalid local audience")
        yield params
        return

    if params["source"] != "qq":
        event = runtime.im.for_run(run_id, params["source"])
        if not event or im_identity.audience(event) != params["audience"]:
            raise ValueError("No current IM conversation")
        members = runtime.im.history_senders(event)
        params.update(account=event.accountId, self=event.selfId, peer=event.peerId,
                      plugin=event.pluginId, tenant=event.tenantId, app=event.appId,
                      kind=event.conversationKind, thread=event.threadId,
                      restrict_senders=True, senders=json.dumps(members), instant=True)
        yield params
        if not runtime.im.authorizes(event):
            raise ValueError("IM permission was withdrawn")
        return
    current = db.query("SELECT * FROM inbox WHERE run_id=? AND source='qq' AND audience=?",
                       (run_id, params["audience"]))
    if len(current) != 1:
        raise ValueError("Missing current QQ scope")
    inbox = current[0]
    with social.lock:
        authorization = social.authorize_action("history.list", {"peerId": inbox["peer_id"]},
            account_id=inbox["account_id"], revision=int(inbox["policy_revision"]), audience=params["audience"])
        config = social._account("qq")
        if (authorization["expectedSelfId"] != inbox["self_id"]
                or not social._peer_allowed(config, inbox["sender_id"])):
            raise ValueError("Missing current QQ scope")
        allowed = social._allowed_people(config)
        params.update(account=inbox["account_id"], self=inbox["self_id"], peer=inbox["peer_id"],
                      restrict_senders=allowed is not None, senders=json.dumps(allowed or []), incoming=inbox)
        yield params


def _from_history(params):
    scoped = params["source"] != "meeting"
    join = """JOIN inbox q ON q.run_id=m.run_id AND q.source=:source AND q.account_id=:account
        AND q.self_id=:self AND q.peer_id=:peer AND q.audience=:audience
        AND (:restrict_senders=0 OR q.sender_id IN (SELECT value FROM json_each(:senders)))""" if scoped else ""
    if params.get("instant"):
        join += """ AND json_valid(q.im_event)
            AND json_extract(q.im_event,'$.conversationKind')=:kind
            AND json_extract(q.im_event,'$.pluginId')=:plugin
            AND json_extract(q.im_event,'$.tenantId')=:tenant
            AND json_extract(q.im_event,'$.appId')=:app
            AND json_extract(q.im_event,'$.threadId') IS :thread
            AND json_extract(q.im_event,'$.senderId')=q.sender_id
            AND json_extract(q.im_event,'$.senderType')='user'
            AND json_extract(q.im_event,'$.contentType')='text'"""
    return f"""FROM messages m JOIN runs r ON r.id=m.run_id
        LEFT JOIN run_audiences a ON a.run_id=m.run_id {join}
        WHERE m.session_id=:session AND m.visible=1 AND m.role IN ('user','assistant') AND m.source=:source
        AND r.rowid<:ordinal AND r.status!='failed' AND coalesce(a.audience,'owner')=:audience
        AND m.seq<coalesce((SELECT min(cur.seq) FROM messages cur WHERE cur.run_id=:run AND cur.session_id=:session),
                           9223372036854775807)
        AND m.run_id!=coalesce((SELECT origin_run_id FROM run_retries WHERE run_id=:run),'')
        AND NOT EXISTS (SELECT 1 FROM intro_runs ir WHERE ir.run_id=m.run_id)
        AND NOT EXISTS (SELECT 1 FROM messages old JOIN suppressed_sources s ON s.event_id=old.event_id
                        WHERE old.run_id=m.run_id AND old.session_id=:session)"""


def _handoff(params):
    """An interrupted run may have made changes before any text became visible."""
    if params["source"] != "meeting" or params["query"] or params["before"] != MAX_CURSOR:
        return {}
    from .native_control import native_control

    previous = native_control.recent_input()
    if not previous:
        return {}
    rid, evidence = previous
    # Only the latest local window task can contribute steps. Ordinary
    # intervening dialogue does not make it the previous interrupted input.
    eligible = db.query("""SELECT r.status,
        r.rowid=(SELECT max(rowid) FROM runs WHERE source='meeting' AND rowid<:ordinal) AS previous
        FROM runs r JOIN run_audiences a ON a.run_id=r.id
        WHERE r.id=:previous AND r.source='meeting' AND r.rowid<:ordinal AND a.audience=:audience
        AND r.status IN ('interrupted','generated','shown')
        AND NOT EXISTS (SELECT 1 FROM intro_runs WHERE run_id IN (r.id,:run))
        AND NOT EXISTS (SELECT 1 FROM run_retries WHERE run_id IN (r.id,:run))
        AND NOT EXISTS (SELECT 1 FROM messages m JOIN suppressed_sources s ON s.event_id=m.event_id
                        WHERE m.run_id=r.id)
        AND EXISTS (SELECT 1 FROM messages m WHERE m.run_id=r.id AND m.session_id=:session
                    AND m.role='user' AND m.source='meeting')""", {**params, "previous": rid})
    if not eligible or checkpoint.pi_revoked(rid):
        return {}
    if eligible[0]["status"] != "interrupted" or not eligible[0]["previous"]:
        evidence.pop("lastDesktopInput", None)
    return evidence


class HandoffProjection:
    """Only the next request may see these steps. Keep them out of Pi's journal and result pages."""

    def __init__(self):
        self.pending = None

    def detach(self, call_id, result, page):
        keys = ("recentDesktopSteps", "desktopHandoff", "lastDesktopInput")
        facts = {key: page.pop(key) for key in keys if key in page}
        if facts:
            self.pending = (call_id, facts)
            result["content"] = json.dumps(page, ensure_ascii=False)

    def project(self, rows):
        """Reserve the facts before budget checks. Never attach them to a page reference."""
        if not self.pending:
            return
        call_id, facts = self.pending
        matches = [row for row in rows if row.get("role") == "tool" and row.get("tool_call_id") == call_id]
        if len(matches) != 1:
            return
        row, = matches
        try:
            page = json.loads(row["content"])
        except (KeyError, TypeError, ValueError):
            return
        if isinstance(page, dict) and isinstance(page.get("messages"), list):
            row["content"] = json.dumps({**facts, **page}, ensure_ascii=False)

    def delivered(self, projection):
        """A grant can be lost while fitting the request or materializing other tools' images."""
        if not self.pending:
            return
        call_id, facts = self.pending
        self.pending = None
        if current_handoff() == facts:
            return
        for row in projection:
            if row.get("role") != "tool" or row.get("tool_call_id") != call_id:
                continue
            try:
                page = json.loads(row["content"])
            except (KeyError, TypeError, ValueError):
                continue
            if isinstance(page, dict) and "desktopHandoff" in page:
                for key in facts:
                    page.pop(key, None)
                row["content"] = json.dumps(page, ensure_ascii=False)


def current_handoff():
    """Recheck the owner, grant and transcript at the model boundary, not just at lookup."""
    try:
        with _scope() as params:
            return _handoff({**params, "query": "", "before": MAX_CURSOR})
    except (ValueError, SocialError):
        return {}


def _forward_reference(info, peer):
    return {"operation": "forward", "peerId": peer, "messageId": info["providerMessageId"],
            "forwardElementId": qq_forwards.reference(info)}


def _page(params):
    qq = params["source"] == "qq"
    media_scope = """json_extract(v.scope,'$.source')='qq' AND json_extract(v.scope,'$.accountId')=:account
            AND json_extract(v.scope,'$.selfId')=:self AND json_extract(v.scope,'$.peerId')=:peer""" if qq else (
                "coalesce(json_extract(v.scope,'$.source'),'')!='qq'")
    visible_text = "coalesce(m.display_text,m.text)"
    if qq:
        dialogue_input.voice_schema()
        speech = f"""SELECT group_concat(char(10)||v.transcript, '') FROM dialogue_voice v
            WHERE v.run_id=m.run_id AND v.audience=:audience AND {media_scope}"""
        visible_text = f"""CASE WHEN m.role='user'
            THEN trim(coalesce(q.display_text,{visible_text}) || coalesce(({speech}),''),char(10))
            ELSE {visible_text} END"""
    identity = ", q.sender_id, q.qq_metadata" if qq else ""
    if params.get("instant"):
        identity = ", q.sender_id, json_extract(q.im_event,'$.senderName') AS sender_name"
    rows = db.query(f"""WITH eligible AS (
          SELECT m.seq,m.role,m.at,m.run_id,m.event_id,{visible_text} AS body{identity}
          {_from_history(params)} AND m.seq<:before
        ) SELECT *, instr(lower(body),lower(:query))-1 AS match_at FROM eligible
        WHERE :query='' OR match_at>=0 ORDER BY seq DESC LIMIT :limit""", params)
    more = len(rows) == params["limit"]
    selected = rows[:-1] if more else rows
    # Fetch references, never image bytes, and omit deleted or foreign media.
    run_ids = [] if params.get("instant") else [row["run_id"] for row in selected if row["role"] == "user"]
    if run_ids:
        vision.schema()
    refs = db.query(f"""SELECT ri.run_id,v.id FROM run_images ri JOIN vision_images v ON v.id=ri.image_id
        WHERE ri.run_id IN (SELECT value FROM json_each(:ids)) AND v.audience=:audience
          AND length(v.id)=32 AND v.id NOT GLOB '*[^0-9a-f]*' AND {media_scope}
        ORDER BY ri.rowid""", {**params, "ids":json.dumps(run_ids)}) if run_ids else []
    images = {}
    for ref in refs:
        images.setdefault(ref["run_id"], []).append(ref["id"])
    playback = {}
    if params["source"] == "meeting":
        from . import reply_playback
        playback = reply_playback.observations({r["run_id"] for r in selected if r["role"] == "assistant"})
    messages = []
    # Account for the serialized envelope and largest cursor before adding rows.
    handoff = _handoff(params)
    if qq and not params["query"] and params["before"] == MAX_CURSOR:
        observed = qq_forwards.recent(params["incoming"])[:2]
        if observed:
            handoff["observedForwards"] = [_forward_reference(meta, params["peer"]) for meta in observed]
    envelope = {"messages": [], "hasMore": False, "nextBeforeSeq": MAX_CURSOR, **handoff}
    remaining = MAX_PAGE_BYTES - len(json.dumps(envelope).encode("utf-8"))
    for row in selected:  # Keep newest matches first when byte capacity cuts a page short.
        text = row["body"]
        start = max(0, min(row["match_at"] - EXCERPT // 3, len(text) - EXCERPT))
        item = {"seq": row["seq"], "at": row["at"][:80], "role": row["role"], "text": text[start:start + EXCERPT]}
        if row["role"] == "assistant":
            item.update(playback.get(row["event_id"], {}))
        if len(text) > EXCERPT:
            item["truncated"] = True
        if row["role"] == "user":
            if row["run_id"] in images:
                item["imageIds"] = images[row["run_id"]][:vision.MAX_COUNT]
            if params.get("instant"):
                item["sender"] = {"senderId": row["sender_id"]}
                if isinstance(row["sender_name"], str):
                    item["sender"]["name"] = row["sender_name"][:160]
            if qq:
                info = json.loads(row["qq_metadata"])
                if info.get("providerMessageId") and qq_forwards.reference(info):
                    item["forward"] = _forward_reference(info, params["peer"])
                item["sender"] = {"qqId": row["sender_id"][:20], **{
                    key: info[key][:160] for key in ("nickname", "remark", "groupCard") if isinstance(info.get(key), str)
                }}
        size = len(json.dumps(item, ensure_ascii=False).encode("utf-8")) + (2 if messages else 0)
        if size > remaining:
            if messages:
                more = True
                break
            # Even an all-control-character message with long names must make progress.
            # A full literal query fits the short excerpt, even at the end of the message.
            start = min(max(0, row["match_at"]), max(0, len(text) - MAX_QUERY))
            item.update(text=text[start:start + MAX_QUERY], truncated=True)
            size = len(json.dumps(item, ensure_ascii=False).encode("utf-8"))
        messages.append(item)
        remaining -= size
    messages.reverse()
    return {**handoff, "messages": messages, "hasMore": more,
            "nextBeforeSeq": messages[0]["seq"] if more else None}


def check_image(image_id, media_scope):
    """An opaque image ID from QQ text cannot widen the current tool's scope."""
    if not current_run.get():
        return
    try:
        with _scope() as params:
            if params.get("instant"):
                raise ValueError("This IM adapter only receives text")
            if params["source"] == "qq":
                if (media_scope.get("source"), media_scope.get("accountId"),
                    media_scope.get("selfId"), media_scope.get("peerId")) != (
                    "qq", params["account"], params["self"], params["peer"]):
                    raise ValueError("Different QQ conversation")
            elif media_scope.get("source") == "qq":
                raise ValueError("Different channel")
            params["image"] = image_id
            if db.query("SELECT 1 FROM run_images WHERE run_id=:run AND image_id=:image", params):
                return
            if not db.query(f"""SELECT 1 {_from_history(params)} AND m.role='user'
                AND EXISTS (SELECT 1 FROM run_images ri WHERE ri.image_id=:image AND ri.run_id=m.run_id)
                LIMIT 1""", params):
                raise ValueError("No visible source")
    except (ValueError, SocialError) as error:
        raise vision.VisionError("vision.unavailable") from error


def read_image(args):
    """Resolve a reference under the same authority as history_read."""
    image_id = args.get("imageId")
    scope = vision.attached_image_scope(image_id, checkpoint.audience())
    check_image(image_id, scope)
    if scope.get("source") == "qq" and not social._account("qq")["permissions"].get("history"):
        raise vision.VisionError("vision.historyDenied")
    return json.dumps({"imageId": image_id})
