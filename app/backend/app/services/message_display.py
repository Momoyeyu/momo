"""User-visible channel content, separate from model-only attachment annotations."""
import json
from ..core import db
from ..models import StoredMessage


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

def for_runs(run_ids):
    """Match a retry by its current or original run. The latest inbox row wins."""
    if not run_ids or not db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inbox'"):
        return {}
    rows = db.query("""
        WITH requested AS (SELECT value FROM json_each(?))
        SELECT run_id AS target, seq, text, display_text, attachments FROM inbox
        WHERE source='qq' AND run_id IN requested
        UNION ALL
        SELECT retry_of AS target, seq, text, display_text, attachments FROM inbox
        WHERE source='qq' AND retry_of!='' AND retry_of IN requested
        ORDER BY seq DESC
    """, (json.dumps(run_ids),))
    result = {}
    for row in rows:
        if row["target"] not in result:
            result[row["target"]] = incoming(row)
    return result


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


def project(rows, *, for_model=False) -> list[StoredMessage]:
    """Resolve attachments and inbox text once for the selected page of visible events."""
    from .dialogue_input import media_for_runs

    users = [row for row in rows if row["role"] == "user"]
    media = media_for_runs([row["run_id"] for row in users])
    qq_ids = [row["run_id"] for row in users if row["source"] == "qq"]
    originals = {} if for_model else for_runs(qq_ids)
    transcripts = {}
    if for_model and qq_ids:
        # Only clips admitted by the media projection may supply speech.
        clips = [clip for rid in qq_ids for clip in media.get(rid, {}).get("voices", ())]
        if clips:
            transcripts = dict(db.query("""
                SELECT id, transcript FROM dialogue_voice
                WHERE id IN (SELECT value FROM json_each(?)) AND transcript != ''
            """, (json.dumps(clips),)))

    messages = []
    for row in rows:
        run_id = row["run_id"]
        attachments = media.get(run_id, {}) if row["role"] == "user" else {}
        text = row["display_text"] if row["display_text"] is not None else row["text"]
        if row["role"] == "user" and row["source"] == "qq":
            if for_model:
                speech = [transcripts[clip] for clip in attachments.get("voices", ()) if clip in transcripts]
                text = "\n".join([row["text"], *speech])
            else:
                text = originals.get(run_id, row["text"])
        messages.append({
            **attachments, **_channel(row), "role": row["role"], "text": text,
            "at": row["at"], "seq": int(row["seq"]), "eventId": row["event_id"],
            "runId": run_id, "source": row["source"], "externalMessageId": row["external_message_id"],
        })
    return messages
