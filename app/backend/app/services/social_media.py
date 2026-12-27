"""Bounded, private per-account attachment library. Models see opaque IDs only."""
from __future__ import annotations
import base64
import hashlib
import codecs
import json
import os
from pathlib import Path
import re
import stat
import threading
import uuid
from ..core import state
from ..core.qq_install import _write_private
from . import qq_audio
from .social import social, SocialError

MAX_BYTES=8*1024*1024
MAX_TOTAL=64*1024*1024
MIMES = qq_audio.AUDIO_TYPES | {
    'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'video/mp4',
    'application/pdf', 'text/plain', 'application/octet-stream',
}
AUDIO_ALIASES = {'audio/x-m4a': 'audio/mp4', 'audio/x-flac': 'audio/flac', 'audio/x-aac': 'audio/aac',
                 'audio/mp3': 'audio/mpeg', 'audio/wave': 'audio/wav', 'application/ogg': 'audio/ogg'}
lock=threading.RLock()

def binding():
    with social.lock:
        account=social._account('qq')
        return {key:account.get(key) for key in ('accountId','expectedSelfId','policyRevision')}

def _root(expected=None):
    account=social._account('qq')
    if expected is not None and any(account.get(key)!=expected.get(key) for key in ('accountId','expectedSelfId','policyRevision')):
        raise SocialError('QQ attachment authorization changed')
    identity=account.get('expectedSelfId')
    if not identity:
        raise SocialError('Log in to a QQ account first')
    key=hashlib.sha256((account['accountId']+':'+identity).encode()).hexdigest()
    parent=state.DATA_DIR/'social-media'
    root=parent/key
    if parent.is_symlink() or root.is_symlink():raise SocialError('Invalid media directory')
    root.mkdir(parents=True,exist_ok=True,mode=0o700)
    if parent.is_symlink() or root.is_symlink():raise SocialError('Invalid media directory')
    return root

def _id(value):
    if not isinstance(value,str) or not re.fullmatch('[a-f0-9]{32}',value):
        raise SocialError('Invalid media ID')
    return value

def _read(path,limit):
    fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW)
    with os.fdopen(fd,'rb') as source:
        info=os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_size>limit:
            raise SocialError('Invalid media resource')
        return source.read(limit+1)

def _metadata(root,media_id):
    item=json.loads(_read(root/(media_id+'.json'),4096))
    if not isinstance(item, dict) or item.get('mediaId')!=media_id:
        raise SocialError('Invalid media resource')
    return item


def _public(item):
    return {key: item[key] for key in ('mediaId', 'name', 'mime', 'size')}


def _make_room(root, size):
    """Expire only intact QQ downloads, oldest first. Never reclaim player uploads."""
    files = [(path.lstat(), path) for path in root.glob('*.bin')]
    count = len(files) + 1
    total = sum(info.st_size for info, _ in files) + size
    expired = []
    for info, path in sorted(files, key=lambda pair: pair[0].st_mtime_ns):
        if count <= 200 and total <= MAX_TOTAL:
            break
        if not stat.S_ISREG(info.st_mode) or not re.fullmatch('[a-f0-9]{32}', path.stem):
            continue
        try:
            item = _metadata(root, path.stem)
            source = item.get('sourceRef')
            if (not isinstance(source, list) or len(source) != 3
                    or not all(isinstance(part, str) and part for part in source)
                    or item.get('size') != info.st_size
                    or item.get('sha256') != hashlib.sha256(_read(path, MAX_BYTES)).hexdigest()):
                continue
        except (OSError, ValueError):
            continue
        expired.append(path)
        count -= 1
        total -= info.st_size
    if count > 200 or total > MAX_TOTAL:
        raise SocialError('Attachment library is full; remove files first')
    for path in expired:
        path.unlink()
        path.with_suffix('.json').unlink()


def listing(audience='owner'):
    with social.lock, lock:
        root=_root();items=[]
        for entry in root.glob('*.json'):
            if not re.fullmatch('[a-f0-9]{32}',entry.stem):continue
            try:
                row=_metadata(root,entry.stem)
                if row.get('audience')==audience and 'sourceRef' not in row:
                    items.append(_public(row))
            except (OSError, ValueError, KeyError):
                continue
        return items[:200]

def store(name,mime,data,*,audience='owner',expected=None,source_ref=None):
    name=str(name or '')
    if (not name or len(name)>160 or name in {'.','..'} or any(ord(c)<32 or c in '/\\' for c in name)
        or Path(name).suffix.lower() in {'.exe','.dll','.app','.sh','.bat','.cmd','.ps1','.js','.html','.svg'}):
        raise SocialError('Use a plain attachment filename')
    if not isinstance(mime, str):
        raise SocialError('Unsupported attachment type')
    mime = AUDIO_ALIASES.get(mime, mime)
    if mime not in MIMES or not isinstance(data,bytes) or not 0<len(data)<=MAX_BYTES:
        raise SocialError('Unsupported attachment or size exceeds 8 MiB')
    digest = hashlib.sha256(data).hexdigest()
    with social.lock, lock:
        root=_root(expected)
        revision = social._account('qq')['policyRevision'] if source_ref else None
        if source_ref:
            for entry in root.glob('*.json'):
                if not re.fullmatch('[a-f0-9]{32}', entry.stem):
                    continue
                try:
                    old = _metadata(root, entry.stem)
                    if (old.get('sourceRef') != source_ref or old.get('sourceRevision') != revision
                            or old.get('sha256') != digest
                            or old.get('audience') != audience or old.get('size') != len(data)
                            or _read(entry.with_suffix('.bin'), MAX_BYTES) != data):
                        continue
                    current = _public(old)
                except (OSError, ValueError, KeyError):
                    continue
                # A targeted re-read can recognize a formerly opaque recording.
                # Preserve the media ID, reference, original bytes and audience.
                if current['mime'] == 'application/octet-stream' and mime != current['mime']:
                    _write_private(entry, json.dumps({**old, 'mime': mime}, ensure_ascii=False).encode())
                    current['mime'] = mime
                return current
        _make_room(root, len(data))
        media_id=uuid.uuid4().hex
        item={'mediaId':media_id,'name':name,'mime':mime,'size':len(data),'audience':audience,
              'sha256':digest}
        if source_ref:
            item.update(sourceRef=source_ref, sourceRevision=revision)
        paths=[]
        try:
            for suffix,content in [('bin',data),('json',json.dumps(item,ensure_ascii=False).encode())]:
                path=root/(media_id+'.'+suffix)
                fd=os.open(path,os.O_CREAT|os.O_EXCL|os.O_WRONLY|os.O_NOFOLLOW,0o600);paths.append(path)
                with os.fdopen(fd,'wb') as out:out.write(content)
        except Exception:
            for path in paths:path.unlink(missing_ok=True)
            raise
    return _public(item)

def payload(media_id,*,audience='owner',expected=None):
    with social.lock, lock:
        root=_root(expected);media_id=_id(media_id)
        try:
            item=_metadata(root,media_id)
            if item.get('audience')!=audience:raise SocialError('Attachment belongs to another conversation')
            # A linked player's private chat shares owner memories, never file
            # authority. A fetched attachment is bound to its exact source.
            origin = item.get('sourceRef')
            # Downloads were admitted for one sender policy. Re-fetch after
            # a settings change before the same file may be sent again.
            if origin and expected is not None and item.get('sourceRevision') != expected['policyRevision']:
                raise SocialError('Attachment authorization changed')
            if expected is not None and not expected.get('localOwner'):
                if (origin and origin[0] != expected.get('peerId')) or (not origin and audience=='owner'):
                    raise SocialError('Attachment is not available in this conversation')
            data=_read(root/(media_id+'.bin'),MAX_BYTES)
            if len(data)!=item['size'] or (item.get('sha256') and hashlib.sha256(data).hexdigest()!=item['sha256']):
                raise SocialError('Attachment changed')
            return {'name':item['name'],'mime':item['mime'],'dataBase64':base64.b64encode(data).decode()}
        except (OSError,ValueError,KeyError):
            raise SocialError('Attachment is unavailable') from None

def remove(media_id):
    with social.lock, lock:
        root=_root();media_id=_id(media_id)
        for suffix in ('json','bin'):(root/(media_id+'.'+suffix)).unlink(missing_ok=True)


def store_result(result, *, audience, expected):
    """Decode only the attachment explicitly requested by this QQ turn."""
    if not isinstance(result, dict):
        raise SocialError('Invalid attachment result')
    name, mime, encoded = result.get('name'), result.get('mime'), result.get('dataBase64')
    if (not isinstance(name, str) or not isinstance(mime, str) or not isinstance(encoded, str)
            or len(encoded) > 4 * ((MAX_BYTES + 2) // 3)):
        raise SocialError('Invalid attachment result')
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise SocialError('Invalid attachment result') from None
    if not 0 < len(data) <= MAX_BYTES:
        raise SocialError('Invalid attachment size')

    # QQ sends ordinary files without a specific media type. Keep the original
    # bytes for file replies and only promote a recording after a real decode.
    mime = AUDIO_ALIASES.get(mime, mime)
    kind = mime
    if mime == 'application/octet-stream':
        if data[4:8] == b'ftyp':
            from .qq_video import mp4_type
            kind = mp4_type(data)
        else:
            kind = qq_audio.recording_type(data)
    metadata = {}
    if kind in qq_audio.AUDIO_TYPES or kind == 'audio/x-momo-pcm16':
        from . import asr, dialogue_input
        from .prompt import conversation_lang
        try:
            pcm = qq_audio.pcm_bytes(data, kind)
            mime = kind
            if mime == 'audio/x-momo-pcm16':
                data, mime = qq_audio.wav_bytes(pcm), 'audio/wav'
                name = Path(name).stem + '.wav'
            metadata['transcript'] = dialogue_input.transcribe(pcm, conversation_lang(state.load()))
        except (ValueError, asr.AsrError):
            metadata['transcriptionStatus'] = 'unavailable'
    elif mime.startswith('image/'):
        from . import vision
        try:
            metadata = vision.prepare_qq_preview(data, expected, {})
        except (ValueError, OSError):
            metadata['previewStatus'] = 'unavailable'
    elif kind == 'video/mp4' or result.get('kind') == 'video':
        from . import asr, dialogue_input, qq_video, vision
        from .prompt import conversation_lang
        try:
            info = qq_video.sample_mp4(data)
            metadata.update(duration=info['duration'], sampleSeconds=info['sampleSeconds'],
                            previewFormat='chronological frames from left to right',
                            **vision.prepare_qq_preview(info['thumbnail'], expected, {}))
            mime = 'video/mp4'
        except (ValueError, OSError):
            metadata['previewStatus'] = 'unavailable'
        # Keep the visual result when a track is absent, too long, or cannot
        # be transcribed. Never start ASR during ordinary frame projection.
        try:
            pcm = qq_audio.video_speech(data)
            if pcm:
                metadata['transcript'] = dialogue_input.transcribe(pcm, conversation_lang(state.load()))
                metadata['audioStatus'] = 'transcribed'
            else:
                metadata['audioStatus'] = 'no_track'
        except (ValueError, OSError, asr.AsrError):
            metadata['audioStatus'] = 'unavailable'
    elif name.lower().endswith(('.txt', '.md', '.csv', '.json', '.log', '.yaml', '.yml')) or mime == 'text/plain':
        try:
            limit = 8192
            text = codecs.getincrementaldecoder('utf-8-sig')().decode(data[:limit], final=len(data) <= limit)
            if not any(ord(char) < 32 and char not in '\r\n\t' for char in text):
                metadata.update(text=text[:3000], textTruncated=len(data)>limit or len(text)>3000)
        except UnicodeDecodeError:
            pass
    params = expected['params']
    element = params['elementId']
    if 'forwardPath' in params:
        # Child IDs are local to a single merged row. They are not interchangeable
        # with the same element ID on the envelope or on another page.
        element = json.dumps([params['forwardElementId'], params['forwardPath'], element], separators=(',', ':'))
    source = [expected['peerId'], params['messageId'], element]
    saved = store(name, mime, data, audience=audience, expected=expected, source_ref=source)
    return {**saved, **metadata}
