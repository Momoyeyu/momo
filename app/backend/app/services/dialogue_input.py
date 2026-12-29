"""One model-facing input for local and plugin dialogue.

The inbox retains the sender's original payload. Normalized speech is user
content, and attachment failures are trusted, static observations only.
"""
from dataclasses import dataclass, field
import base64
import json
import secrets
from ..core import db
from .qq_audio import pcm_bytes, wav_bytes

from . import asr, run_context, phone_events, vision
from ..core.plugin_host import HostError


@dataclass
class DialogueInput:
    text: str
    images: list[str] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    speech: list[str] = field(default_factory=list)
    forwarded: dict | None = None


def transcribe(raw, lang):
    session = asr.AsrSession(lang)
    try:
        text = session.transcribe_recording(raw)
        if not text:
            raise ValueError('no recognizable speech')
        return text
    finally:
        session.close()


@db.once_per_connection
def voice_schema():
    with db._lock:
        db.conn().execute("""CREATE TABLE IF NOT EXISTS dialogue_voice(
            id TEXT PRIMARY KEY, run_id TEXT NOT NULL, element_id TEXT NOT NULL,
            audience TEXT NOT NULL, scope TEXT NOT NULL, pcm BLOB NOT NULL, transcript TEXT,
            UNIQUE(run_id, element_id))""")


def store_voice(row, element_id, pcm):
    voice_schema()
    scope = dict(source=row['source'], accountId=row['account_id'], selfId=row['self_id'], peerId=row['peer_id'])
    if 'sender_id' in row.keys() and row['sender_id']:
        scope['senderId'] = row['sender_id']
    vision.check_media_scope(scope, row['audience'])
    with db.tx() as conn:
        if conn.execute('SELECT 1 FROM dialogue_voice WHERE run_id=? AND element_id=?',
                        (row['run_id'], element_id)).fetchone():
            return
        if conn.execute('SELECT COALESCE(SUM(length(pcm)),0) FROM dialogue_voice').fetchone()[0] + len(pcm) > vision.MAX_LIBRARY:
            raise ValueError('voice storage full')
        conn.execute('INSERT INTO dialogue_voice VALUES(?,?,?,?,?,?,NULL)',
                     (secrets.token_hex(16), row['run_id'], element_id, row['audience'], json.dumps(scope), pcm))
    if row["source"] == "qq":
        phone_events.changed("conversation")


def media_for_runs(run_ids):
    """Attach only media visible under the current account policy."""
    if not run_ids:
        return {}
    voice_schema()
    media = {key: {"images": images} for key, images in vision.for_runs(run_ids).items()}
    clips = db.query("""
        SELECT run_id, id, scope, audience FROM dialogue_voice
        WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid
    """, (json.dumps(run_ids),))
    for clip in clips:
        try:
            vision.check_media_scope(json.loads(clip['scope']), clip['audience'])
        except vision.VisionError:
            continue
        item = media.setdefault(clip["run_id"], {})
        item.setdefault("voices", []).append(clip["id"])
    return media


def voice_wav(clip_id):
    voice_schema()
    rows = db.query('SELECT * FROM dialogue_voice WHERE id=?', (clip_id,))
    if not rows:
        raise ValueError('unavailable')
    clip = rows[0]
    vision.check_media_scope(json.loads(clip['scope']), clip['audience'])
    return wav_bytes(clip['pcm'])


def from_inbox(row, fetch_media):
    """Resolve current QQ elements through the caller's run-bound media.incoming operation."""
    from .run_context import CoordinationError
    from .prompt import conversation_lang
    from ..core.state import load
    content = DialogueInput(row['text'])
    if row['source'] != 'qq':
        return content
    try:
        raw_refs = json.loads(row['attachments'])
    except (TypeError, ValueError):
        raw_refs = None
    if not isinstance(raw_refs, list):
        content.notes.append('Attachment details were unavailable. Do not invent their contents.')
        return content
    refs = [ref for ref in raw_refs if isinstance(ref, dict) and isinstance(ref.get('kind'), str)]
    if len(refs) != len(raw_refs):
        content.notes.append('Some attachment details were unavailable. Do not invent their contents.')
    videos = sum(ref['kind'] == 'video' for ref in refs)
    if videos:
        content.notes.append('A QQ video attachment was received. Only labelled frame samples are visible. '
                             'Use qq_read attachment if you need a speech transcript. Do not infer audio or unseen events.')
    errors = (HostError, CoordinationError, ValueError, asr.AsrError, KeyError, TypeError)
    with run_context.audience_scope(row['audience']):
        if videos or any(ref['kind'] == 'image' for ref in refs):
            try:
                failures = []
                ids = vision.qq_images(row, fetch_media, failures)
                if vision.enabled():
                    content.images = ids[:vision.MAX_COUNT]
                    if content.images:
                        content.notes.append(f'{len(content.images)} decoded QQ image(s) accompany the current message. '
                                             'Use those pixels to interpret the image or sticker; QQ labels are only metadata.')
                    if len(ids) > vision.MAX_COUNT:
                        content.notes.append('Additional images were received beyond the current request limit.')
                else:
                    content.notes.append('Images were received but vision is disabled. Do not claim to see them.')
                if len(ids) < videos + sum(ref['kind'] == 'image' for ref in refs):
                    content.notes.append('Some image or video content was unavailable. Do not invent its contents.')
                    content.notes.extend(failures)
            except errors:
                content.notes.append('Image content was unavailable. Do not guess the cause or its contents.')
        for ref in refs:
            if ref['kind'] != 'audio':
                continue
            try:
                # A cached mediaId from an old client grants no access to a native element.
                if not isinstance(ref.get('elementId'), str) or not ref['elementId'].strip():
                    raise ValueError('Missing audio element')
                item = fetch_media({
                    'peerId': row['peer_id'], 'elementId': ref['elementId'],
                    'messageId': ref.get('messageId') or row['raw_external_id']})['result']
                if (not isinstance(item, dict) or not isinstance(item.get('dataBase64'), (str, bytes))
                        or not item['dataBase64'] or item.get('kind', 'audio') != 'audio'
                        or not isinstance(item.get('mime', ''), str)):
                    raise ValueError('Invalid audio element')
                pcm = pcm_bytes(base64.b64decode(item['dataBase64'], validate=True), item.get('mime'))
                store_voice(row, ref['elementId'], pcm)
                speech = transcribe(pcm, conversation_lang(load()))
                content.speech.append(speech)
                with db.tx() as conn:
                    conn.execute('UPDATE dialogue_voice SET transcript=? WHERE run_id=? AND element_id=?',
                                 (speech, row['run_id'], ref['elementId']))
            except errors:
                content.notes.append('A voice message could not be transcribed. Do not invent its contents.')
    return content
