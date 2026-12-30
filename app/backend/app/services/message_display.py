"""User-visible channel content, separate from model-only attachment annotations."""
import json
from ..core import db
from ..models import StoredMessage


def unpack(display, metadata):
    """Accept bounded UI parts without promoting adapter internals into the UI."""
    text, parts = display["text"], display.get("parts")
    if not isinstance(parts, list) or not 0 < len(parts) <= 257:
        return text, metadata

    result = []
    remaining = 16000
    for part in parts:
        if isinstance(part, str):
            result.append(part)
            remaining -= len(part)
        elif isinstance(part, dict):
            kind = part.get("type")
            if not isinstance(kind, str) or not 0 < len(kind) <= 32 or not kind.isidentifier():
                return text, metadata
            label = {"type": kind}
            detail, number = part.get("detail"), part.get("id")
            if isinstance(detail, str) and detail:
                label["detail"] = detail
                remaining -= len(detail)
            if isinstance(number, str) and len(number) <= 24 and number.isdecimal():
                label["id"] = number
            result.append(label)
        else:
            return text, metadata
        if remaining < 0:
            return text, metadata
    return text, {**(metadata or {}), "displayParts": result}


def _legacy_parts(metadata):
    # Pre-label QQNT records may still carry the complete, ordered element list.
    # Never infer a type from punctuation in the user's text or from an outbox string.
    parts = metadata.get("parts")
    if not isinstance(parts, list) or not parts or len(parts) > 128:
        return None
    if any(not isinstance(p, dict) or not isinstance(p.get("type"), str) or
           p["type"] == "truncated" for p in parts):
        return None
    display = []
    for part in parts:
        kind = part["type"]
        if "nativeType" not in part and kind not in {"image", "sticker", "file", "face", "audio", "video"}:
            return None
        if kind in {"text", "link", "markdown"}:
            if not isinstance(part.get("text"), str) or not part["text"]:
                return None
            display.append(part["text"])
        elif kind == "mention":
            return None  # Older logs kept the account but not its original @name.
        else:
            label = {"type": kind}
            detail = part.get("name") if kind in {"file", "audio", "video"} else part.get("text")
            if isinstance(detail, str) and detail:
                label["detail"] = detail
            if type(part.get("faceId")) is int:
                label["id"] = str(part["faceId"])
            display.append(label)
    return display if any(isinstance(part, dict) for part in display) else None


def display_parts(metadata):
    return metadata.get("displayParts") or _legacy_parts(metadata)


def labels(metadata, *, row=None, account=None):
    parts = display_parts(metadata)
    preview = metadata.get("forwardPreview")
    if parts and preview and row is not None and account:
        from . import qq_forwards
        # A quote stays inside its bubble. Never expose an earlier account's
        # preview after logout, a scope change or a sender revocation.
        if qq_forwards.authorized(account, row):
            for index, part in enumerate(parts):
                if isinstance(part, dict) and part.get("type") == "forward":
                    parts = [*parts[:index], {"type":"forward_record"}, *preview,
                             *(["\n"] if index+1 < len(parts) else []), *parts[index+1:]]
                    break
    return {"displayParts": parts} if parts else {}


def preview(parts):
    """Bound list previews independently of the full bubble."""
    if not parts:
        return {}
    remaining, result = 120, []
    for part in parts:
        if isinstance(part, str):
            result.append(part[:remaining])
            remaining -= len(part)
        else:
            detail = part.get("detail", "")
            result.append({**part, "detail": detail[:remaining]} if detail else part)
            remaining -= len(detail) + 2
        if remaining <= 0:
            break
    return {"previewParts": result}


def incoming(row):
    if 'display_text' in row.keys() and row['display_text'] is not None:
        return row['display_text']
    text=row['text']
    # Legacy entries predate the original-text projection. Remove only the
    # exact annotations generated for the attached images, not arbitrary prose.
    for item in json.loads(row['attachments'] or '[]'):
        if item.get('kind')!='image': continue
        name=item.get('name','图片')
        for suffix in ('; 内容以实际读取结果为准','；原始内容未授权读取'):
            text=text.replace('[QQ图片: '+name+suffix+']','')
    return text


def _inbox_for_runs(run_ids):
    """Read the selected runs once for labels, sender names and confirmed sends."""
    if not run_ids or not db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox'"):
        return {}
    # Select by run first. Filtering by source before the primary-key
    # lookup can make SQLite scan every QQ event to populate one page.
    rows = db.query("""
        WITH requested AS (SELECT value FROM json_each(?)),
        selected AS MATERIALIZED (
            SELECT run_id AS target, seq FROM inbox WHERE run_id IN requested
            UNION ALL
            SELECT retry_of AS target, seq FROM inbox
            WHERE source='qq' AND retry_of!='' AND retry_of IN requested
        )
        SELECT target, i.seq, i.account_id, i.self_id, i.peer_id, i.sender_id, i.policy_revision, i.audience,
               i.text, i.display_text, i.attachments, i.qq_metadata
        FROM selected s CROSS JOIN inbox i ON i.seq=s.seq WHERE i.source='qq' ORDER BY i.seq
    """, (json.dumps(run_ids),))
    # The latest inbox row wins for a retried turn.
    return {row["target"]: dict(row, metadata=json.loads(row["qq_metadata"])) for row in rows}


def transcript(rows, *, wait_for_names=False) -> list[StoredMessage]:
    """Only the player's live history includes separate QQ tool sends."""
    from .qq_delivery import with_sent_messages
    from .qq_names import label_history

    inbox = _inbox_for_runs([row["run_id"] for row in rows if row["source"] == "qq"])
    messages = project(rows, inbox=inbox)
    _label_im_history(messages)
    if inbox:
        messages = with_sent_messages(messages, inbox)
        label_history(messages, inbox, wait=wait_for_names)
    return messages


def _label_im_history(messages):
    """Add names to local history without exposing a private route or granting replay."""
    from . import im_identity

    external = [m for m in messages if m["source"] not in im_identity.RESERVED]
    if not external or not db.query("SELECT 1 FROM pragma_table_info('inbox') WHERE name='im_event'"):
        return
    runs = list({m["runId"] for m in external})
    events = {row["run_id"]: im_identity.stored_event(row) for row in db.query(
        "SELECT * FROM inbox WHERE im_event IS NOT NULL AND run_id IN (SELECT value FROM json_each(?))",
        (json.dumps(runs),))}
    for message in external:
        event = events.get(message["runId"])
        if not event or event.source != message["source"]:
            continue
        message["conversationKind"] = event.conversationKind
        if event.conversationKind == "group":
            message["conversationName"] = event.peerName or im_identity.hint(event.peerId)
        if message["role"] == "user":
            message["speakerName"] = event.senderName or im_identity.hint(event.senderId)


def _channel(row):
    if row["source"] != "qq" or not row["external_message_id"]:
        return {}
    try:
        parts = json.loads(row["external_message_id"])
    except (TypeError, ValueError):
        return {}
    if isinstance(parts, list) and len(parts) >= 2 and all(isinstance(item, str) for item in parts[:2]):
        return {"accountId": parts[0], "peerId": parts[1]}
    return {}


def project(rows, *, for_model=False, inbox=None) -> list[StoredMessage]:
    """Resolve attachments and inbox text once for the selected page of visible events."""
    from .dialogue_input import media_for_runs

    users = [row for row in rows if row["role"] == "user"]
    media = media_for_runs([row["run_id"] for row in users if row["source"] in {"meeting", "legacy", "qq"}])
    qq_ids = [row["run_id"] for row in users if row["source"] == "qq"]
    if not for_model and inbox is None:
        inbox = _inbox_for_runs(qq_ids)
    account = None
    if not for_model and inbox and any(item["metadata"].get("forwardPreview") for item in inbox.values()):
        from . import mods
        from .social_accounts import accounts
        if mods.integration_root("momo.qq"):
            account = accounts._account("qq")
    transcripts = {}
    if for_model and qq_ids:
        # Only clips admitted by the media projection may supply speech.
        clips = [clip for rid in qq_ids for clip in media.get(rid, {}).get("voices", ())]
        if clips:
            transcripts = dict(db.query("""
                SELECT id, transcript FROM dialogue_voice
                WHERE id IN (SELECT value FROM json_each(?)) AND transcript != ''
            """, (json.dumps(clips),)))

    playback = {}
    if for_model:
        from . import reply_playback
        playback = reply_playback.observations({r["run_id"] for r in rows
                                                if r["role"] == "assistant" and r["source"] == "meeting"})
    messages = []
    for row in rows:
        run_id = row["run_id"]
        attachments = media.get(run_id, {}) if row["role"] == "user" else {}
        text = row["display_text"] if row["display_text"] is not None else row["text"]
        if playback.get(row["event_id"], {}).get("interrupted"):
            text += "\n[Reply interrupted. Do not assume the player heard it.]"
        original = {}
        if row["role"] == "user" and row["source"] == "qq":
            if for_model:
                speech = [transcripts[clip] for clip in attachments.get("voices", ()) if clip in transcripts]
                text = "\n".join([row["text"], *speech])
            else:
                item = inbox.get(run_id)
                original = {"text": incoming(item), **labels(item["metadata"], row=item, account=account)} if item else {"text": row["text"]}
        messages.append({
            **attachments, **_channel(row), "role": row["role"], "text": text, **original,
            "at": row["at"], "seq": int(row["seq"]), "eventId": row["event_id"],
            "runId": run_id, "source": row["source"],
            "externalMessageId": row["external_message_id"] if row["source"] in {"qq", "wechat", "virtual"} else None,
        })
    return messages
