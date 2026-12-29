"""Private image facts, scoped request projection and native vision verification.

Bytes live in SQLite, never in dialogue text, tools, summaries or credentials.
Only materialize() creates ephemeral provider data URLs after authorization.
"""
from __future__ import annotations
import base64
import copy
import hashlib
import io
import json
import math
import re
import secrets
import time
import warnings
from contextlib import contextmanager
from contextvars import ContextVar
from typing import NamedTuple

import httpx
from ..core import db, state
from ..contracts.errors import LlmError
from .llm import apply_thinking, realtime_probe, uses_realtime
from . import phone_events

MAX_BYTES = 10 * 1024 * 1024
MAX_COUNT = 4
MAX_PIXELS = 20_000_000
MAX_STORED = 3 * 1024 * 1024
MAX_LIBRARY = 256 * 1024 * 1024
QQ_IMAGE_NOTE_BUDGET = 96  # at most one frame-order note and three RGB swatches
FORMATS = {'PNG', 'JPEG', 'WEBP', 'GIF'}
_sticker_previews = ContextVar('qq_sticker_previews', default=None)


class _StickerPreview(NamedTuple):
    pixels: bytes
    width: int
    height: int
    animated: bool
    authorization: dict
    audience: str


@contextmanager
def sticker_preview_scope(previews):
    token = _sticker_previews.set(previews)
    try:
        yield
    finally:
        _sticker_previews.reset(token)


def prepare_sticker_preview(result, authorization):
    """Keep decoded pixels inside this model turn; return only text-safe metadata."""
    return prepare_qq_preview(base64.b64decode(result['dataBase64'], validate=True),
                              authorization, {'stickerId': authorization['params']['stickerId']})


def prepare_qq_preview(raw, authorization, response):
    from . import run_context
    if not enabled():
        return {**response, 'previewStatus': 'vision_disabled'}
    previews = _sticker_previews.get()
    if previews is None:
        return {**response, 'previewStatus': 'no_active_turn'}
    pixels, w, h, animated = normalize(raw, max_edge=1024, qq_media=True)
    if len(previews) >= MAX_COUNT:
        del previews[next(iter(previews))]
    ident = secrets.token_hex(16)
    previews[ident] = _StickerPreview(pixels, w, h, animated, authorization, run_context.audience())
    return {**response, 'previewStatus': 'ready', 'previewId': ident, 'width': w, 'height': h}


def sticker_preview_parts(ids):
    previews = _sticker_previews.get() or {}
    parts = []
    for ident in ids:
        if ident in previews:
            preview = previews[ident]
            params = preview.authorization['params']
            label = 'sticker ' + params['stickerId'] if 'stickerId' in params else 'attachment ' + params['elementId']
            parts.extend([{'type':'text', 'text':'Requested QQ ' + label + ' (untrusted image):'},
                          {'type':'image_url', 'image_url':{'url':'momo-sticker:'+ident},
                           'vision_tokens':image_cost(preview.width,preview.height) + QQ_IMAGE_NOTE_BUDGET}])
    return parts

class VisionError(ValueError):
    pass


@db.once_per_connection
def schema():
    with db._lock:
        c = db.conn()
        c.execute('''CREATE TABLE IF NOT EXISTS vision_images(
            id TEXT PRIMARY KEY, audience TEXT NOT NULL, scope TEXT NOT NULL,
            mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL,
            animated INTEGER NOT NULL, data BLOB NOT NULL, created REAL NOT NULL)''')
        c.execute('CREATE TABLE IF NOT EXISTS run_images(run_id TEXT NOT NULL,image_id TEXT NOT NULL,PRIMARY KEY(run_id,image_id))')
        c.execute('CREATE TABLE IF NOT EXISTS vision_proofs(fingerprint TEXT PRIMARY KEY,at REAL NOT NULL)')


def fingerprint(cfg):
    return hashlib.sha256(json.dumps([cfg.get(k, '') for k in ('url', 'key', 'model')]).encode()).hexdigest()


def verified(cfg):
    schema()
    return bool(db.query('SELECT 1 FROM vision_proofs WHERE fingerprint=?', (fingerprint(cfg),)))


def enabled(cfg=None):
    cfg = cfg if cfg is not None else state.load()['settings']['llm']
    return cfg.get('vision') is True and verified(cfg)


def require_enabled(cfg=None):
    if not enabled(cfg):
        raise VisionError('vision.disabled')


def _qq_animation(image, max_edge):
    """A bounded left-to-right sample, including what appears after a blank cover."""
    from PIL import Image

    frames = []
    # Pillow composites disposal/transparency as it advances through GIF/APNG/WebP.
    # Bound both decoding work and retained thumbnails for very long animations.
    remaining_pixels = 48_000_000
    signature = None
    for index in range(24):
        try:
            image.seek(index)
        except EOFError:
            break
        pixels = image.width * image.height
        if pixels > MAX_PIXELS or pixels > remaining_pixels:
            break
        remaining_pixels -= pixels
        if index > 2 and index % 4:
            continue
        frame = image.convert('RGBA')
        frame.thumbnail((max_edge // 3, max_edge // 3), Image.Resampling.LANCZOS)
        visible = Image.new('RGB', frame.size, 'white')
        visible.paste(frame, mask=frame.getchannel('A'))
        sample = visible.resize((24, 24), Image.Resampling.BILINEAR).tobytes()
        if sample != signature:
            frames.append(visible)
            signature = sample
    if len(frames) > 3:
        frames = [frames[0], frames[len(frames)//2], frames[-1]]
    strip = Image.new('RGB', (sum(f.width for f in frames), max(f.height for f in frames)), 'white')
    x = 0
    for frame in frames:
        strip.paste(frame, (x, 0))
        x += frame.width
    return strip


def normalize(raw, *, max_edge=1536, qq_media=False):
    if max_edge not in (512,1024,1536): raise VisionError("vision.size")
    if not raw or len(raw) > MAX_BYTES:
        raise VisionError('vision.size')
    from PIL import Image, ImageOps, UnidentifiedImageError

    try:
        with warnings.catch_warnings():
            warnings.simplefilter('error', Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as image:
                if image.format not in FORMATS or image.width * image.height > MAX_PIXELS:
                    raise VisionError('vision.format')
                animated = bool(getattr(image, 'is_animated', False))
                image.seek(0)
                if animated and qq_media:
                    clean = _qq_animation(image, max_edge)
                else:
                    if (image.format == 'PNG' and not animated and image.mode in ('RGB', 'RGBA')
                            and max(image.size) <= max_edge):
                        # Native captures already fit. Avoid two full-frame copies.
                        # An RGB PNG can still carry a transparent colour key.
                        ImageOps.exif_transpose(image, in_place=True)
                        if 'transparency' in image.info:
                            image = image.convert('RGBA')
                    else:
                        image = ImageOps.exif_transpose(image).convert('RGBA')
                        image.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
                    # Fresh pixels strip EXIF, XMP, comments and embedded profiles.
                    clean = Image.new('RGB', image.size, 'white')
                    clean.paste(image, mask=image.getchannel('A') if image.mode == 'RGBA' else None)
                out = io.BytesIO()
                clean.save(out, 'JPEG', quality=88, optimize=True)
                data = out.getvalue()
                if len(data) > MAX_STORED:
                    raise VisionError('vision.size')
                return data, clean.width, clean.height, animated
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError, Image.DecompressionBombWarning, Image.DecompressionBombError) as error:
        if isinstance(error, VisionError):
            raise
        raise VisionError('vision.format') from None


def store(raw, *, audience='owner', scope=None):
    data, width, height, animated = normalize(raw, qq_media=(scope or {}).get('source') == 'qq')
    schema()
    image_id = secrets.token_hex(16)
    with db.tx() as c:
        # Remove abandoned drafts; attached history is never evicted for space.
        c.execute('DELETE FROM vision_images WHERE created<? AND NOT EXISTS(SELECT 1 FROM run_images r JOIN messages m ON m.run_id=r.run_id WHERE r.image_id=vision_images.id AND m.visible=1)', (time.time()-86400,))
        size = c.execute('SELECT COALESCE(SUM(length(data)),0) FROM vision_images').fetchone()[0]
        if size + len(data) > MAX_LIBRARY:
            raise VisionError('vision.libraryFull')
        c.execute('INSERT INTO vision_images VALUES(?,?,?,?,?,?,?,?,?)', (image_id, audience, json.dumps(scope or {}), 'image/jpeg', width, height, int(animated), data, time.time()))
    return {'id':image_id, 'mime':'image/jpeg', 'width':width, 'height':height, 'animated':animated}


def _row(image_id, audience=None, *, pixels=False):
    if not isinstance(image_id, str) or not re.fullmatch('[a-f0-9]{32}', image_id):
        raise VisionError('vision.unavailable')
    schema()
    columns = "id, audience, scope, mime, width, height, animated"
    if pixels:
        columns += ", data"
    rows = db.query(f'SELECT {columns} FROM vision_images WHERE id=?', (image_id,))
    if not rows or audience is not None and rows[0]['audience'] != audience:
        raise VisionError('vision.unavailable')
    row = dict(rows[0])
    check_media_scope(json.loads(row['scope']), row['audience'])
    return row


def check_media_scope(scope, audience):
    if scope.get('source') == 'qq':
        from .social import social
        with social.lock:
            account = social._account('qq')
            if (not account['enabled'] or account.get('quarantined') or not account['permissions'].get('receive')
                or (scope.get('senderId') and not social._peer_allowed(account, scope['senderId']))
                or account['accountId'] != scope.get('accountId')
                or account.get('expectedSelfId') != scope.get('selfId')
                or not social._scope_allowed(account, scope.get('peerId', ''))
                or social._audience(account, scope.get('peerId', '')) != audience):
                raise VisionError('vision.unavailable')


def metadata(image_id, audience=None):
    row = _row(image_id, audience)
    return {key:row[key] for key in ('id','mime','width','height','animated')}


def body(image_id):
    row = _row(image_id, pixels=True)
    return row['data'], row['mime']


def remove_image(image_id):
    row = _row(image_id)  # Locally authenticated explicit deletion, same account gates.
    with db.tx() as c:
        c.execute('DELETE FROM vision_images WHERE id=?', (image_id,))
    if json.loads(row["scope"]).get("source") == "qq":
        phone_events.changed("conversation")


def remove_draft(image_id):
    _row(image_id, 'owner')
    with db.tx() as c:
        c.execute('DELETE FROM vision_images WHERE id=? AND NOT EXISTS(SELECT 1 FROM run_images r JOIN messages m ON m.run_id=r.run_id WHERE r.image_id=? AND m.visible=1)', (image_id, image_id))


def validate_ids(ids, *, audience='owner', local=False):
    if not isinstance(ids, list) or len(ids) > MAX_COUNT or any(not isinstance(i,str) for i in ids) or len(set(ids)) != len(ids):
        raise VisionError('vision.count')
    for image_id in ids:
        row = _row(image_id, audience)
        if local and json.loads(row['scope']).get('source') == 'qq':
            raise VisionError('vision.unavailable')
    return ids


def bind(run_id, ids, audience):
    validate_ids(ids, audience=audience)
    with db.tx() as c:
        for image_id in ids:
            c.execute('INSERT OR IGNORE INTO run_images VALUES(?,?)', (run_id, image_id))


def for_runs(run_ids):
    """Read metadata in input order. History and phone lists never load image bytes."""
    if not run_ids:
        return {}
    schema()
    rows = db.query("""
        SELECT r.run_id, r.image_id, v.id, v.mime, v.width, v.height, v.animated, v.scope, v.audience
        FROM run_images r LEFT JOIN vision_images v ON v.id = r.image_id
        WHERE r.run_id IN (SELECT value FROM json_each(?)) ORDER BY r.rowid
    """, (json.dumps(run_ids),))
    result = {}
    for row in rows:
        try:
            if not row["id"] or not re.fullmatch("[a-f0-9]{32}", row["id"]):
                raise VisionError("vision.unavailable")
            check_media_scope(json.loads(row["scope"]), row["audience"])
            image = {key: row[key] for key in ("id", "mime", "width", "height", "animated")}
        except VisionError:
            image = {"id": row["image_id"], "mime": "image/jpeg", "width": 1, "height": 1, "unavailable": True}
        result.setdefault(row["run_id"], []).append(image)
    return result


def for_run(run_id):
    return for_runs([run_id]).get(run_id, [])


def parts(text, ids, *, audience, cfg, compact=False):
    if not ids:
        return text
    result = [{'type':'text', 'text':text or '[Image]'}]
    for image_id in ids:
        # Existence of an image is a fact even if its bytes are no longer authorized.
        result.append({'type':'text','text':f'[Image reference: {image_id}]'})
        if not compact and enabled(cfg):
            try:
                row = _row(image_id, audience)
                note_budget = QQ_IMAGE_NOTE_BUDGET if json.loads(row['scope']).get('source') == 'qq' else 0
                result.append({'type':'image_url','image_url':{'url':'momo-image:'+image_id},
                               'vision_tokens':image_cost(row['width'],row['height']) + note_budget})
            except VisionError:
                result.append({'type':'text','text':'[Image unavailable; do not guess its contents.]'})
    return result


def image_cost(width, height):
    # Provider-neutral conservative tile allowance, not base64 length or an
    # exact vendor tokenizer. Server usage still feeds the normal 009 policy.
    return 1024 + math.ceil(width/512)*math.ceil(height/512)*1024


def _qq_palette(data):
    """Report measured canvas colors only when a few swatches cover nearly all pixels."""
    from PIL import Image

    with Image.open(io.BytesIO(data)) as image:
        image.draft('RGB', (64, 64))
        image.thumbnail((64, 64), Image.Resampling.NEAREST)
        samples = image.width * image.height
        histogram = image.convert('RGB').getcolors(samples)
    buckets = {}
    for count, rgb in histogram:
        # Merge small JPEG rounding differences while retaining saturated hues.
        key = tuple(channel >> 4 for channel in rgb)
        totals = buckets.setdefault(key, [0, 0, 0, 0])
        totals[0] += count
        for i, channel in enumerate(rgb, 1):
            totals[i] += channel * count
    swatches = sorted(buckets.values(), key=lambda item: -item[0])[:3]
    swatches = [swatch for swatch in swatches if swatch[0] >= samples * .12]
    if sum(item[0] for item in swatches) < samples * .92:
        return None
    colors = []
    for count, red, green, blue in swatches:
        rgb = bytes(round(component / count) for component in (red, green, blue))
        colors.append(f'#{rgb.hex().upper()} (~{round(100 * count / samples)}%)')
    return 'Measured RGB swatches across this decoded image, including its background: ' + ', '.join(colors) + '.'


def fit_history(messages, cfg, tools=None, *, extra_messages=()):
    """Fit authorized images to this request, preserving their full stored originals."""
    from .context_policy import Budget, estimate_request
    safe = Budget.from_config(cfg).safe
    latest_user = max((i for i,m in enumerate(messages) if m.get('role')=='user'),default=-1)
    for index,message in enumerate(messages):
        if index==latest_user or not isinstance(message.get('content'),list): continue
        for part in list(message['content']):
            if estimate_request(messages,tools,extra_messages=extra_messages)<=safe: return
            if part.get('type')=='image_url': message['content'].remove(part)


    if latest_user < 0 or not isinstance(messages[latest_user].get('content'), list):
        return
    if estimate_request(messages, tools, extra_messages=extra_messages) <= safe:
        return
    from . import run_context
    audience = run_context.audience()
    parts = messages[latest_user]['content']
    sizes = []
    for part in parts:
        if part.get('type') != 'image_url':
            continue
        ref = part['image_url']['url']
        if ref.startswith('momo-image:'):
            rows = db.query("SELECT width,height FROM vision_images WHERE id=? AND audience=? AND json_extract(scope,'$.source')='qq'",
                            (ref.removeprefix('momo-image:'), audience))
            if rows:
                sizes.append((part, rows[0]['width'], rows[0]['height']))
        elif ref.startswith('momo-sticker:'):
            preview = (_sticker_previews.get() or {}).get(ref.removeprefix('momo-sticker:'))
            if preview and preview.audience == audience:
                sizes.append((part, preview.width, preview.height))
    # First keep every current image. Reduce the most expensive photo one tier
    # at a time and charge the same aspect ratio we will actually transmit.
    sizes.sort(key=lambda item: image_cost(item[1], item[2]), reverse=True)
    for edge in (1024, 512):
        for part, width, height in sizes:
            if max(width,height) <= edge or part.get('vision_max_edge', 1536) <= edge:
                continue
            scale = edge / max(width,height)
            tokens = image_cost(math.ceil(width * scale), math.ceil(height * scale)) + QQ_IMAGE_NOTE_BUDGET
            if tokens >= part['vision_tokens']:
                continue
            part.update(vision_max_edge=edge, vision_tokens=tokens)
            if estimate_request(messages, tools, extra_messages=extra_messages) <= safe:
                return
    # Keep the first current image and all original opaque references. Additional
    # attachments can be opened individually through the existing scoped tools.
    candidates = {id(part) for part, _, _ in sizes}
    remaining = len(candidates)
    for index in range(len(parts)-1, -1, -1):
        if remaining <= 1:
            break
        if id(parts[index]) in candidates:
            parts[index] = {'type':'text', 'text':'[Additional QQ image received. Read its reference separately before describing it.]'}
            remaining -= 1
            if estimate_request(messages, tools, extra_messages=extra_messages) <= safe:
                return


def materialize(messages, cfg, audience):
    # Only media parts change on the wire. Keep budgeting attributes, tool
    # history and rebuild callbacks out of the materialized copy.
    output = list(messages)
    for index, original in enumerate(messages):
        if not isinstance(original.get('content'), list):
            continue
        message = output[index] = copy.deepcopy(original)
        parts = message['content']
        message['content'] = []
        for part in parts:
            message['content'].append(part)
            if part.get('type') != 'image_url': continue
            require_enabled(cfg)
            # Revocation/config edits while waiting for inference must win.
            current = state.load()['settings']['llm']
            if fingerprint(current) != fingerprint(cfg) or not enabled(current):
                raise VisionError('vision.changed')
            ref = part['image_url']['url']
            if ref.startswith('momo-sticker:'):
                from .social import social, SocialError
                preview = (_sticker_previews.get() or {}).get(ref.removeprefix('momo-sticker:'))
                if preview is None or preview.audience != audience:
                    part.clear()
                    part.update(type='text', text='[QQ sticker preview expired.]')
                    continue
                auth = preview.authorization
                try:
                    social.authorize_action(auth['action'], auth['params'], account_id=auth['accountId'],
                                            revision=auth['policyRevision'], audience=audience, local_owner=auth['localOwner'])
                except SocialError:
                    part.clear()
                    part.update(type='text', text='[QQ sticker preview permission was withdrawn.]')
                    continue
                pixels, mime, from_qq, animated = preview.pixels, 'image/jpeg', True, preview.animated
            else:
                if not ref.startswith('momo-image:'): raise VisionError('vision.unavailable')
                row = _row(ref.removeprefix('momo-image:'), audience, pixels=True)
                pixels, mime = row['data'], row['mime']
                scope = json.loads(row['scope'])
                from_qq, animated = scope.get('source') == 'qq', row['animated']
                if from_qq and (video := scope.get('video')):
                    message['content'].insert(-1, {'type': 'text', 'text':
                        f"QQ video ({video['duration']} s). Sampled frames left to right at "
                        f"{video['sampleSeconds']} s. These frames have no sound. Do not infer unseen events."})
            edge = part.pop('vision_max_edge', None)
            if from_qq and edge is not None:
                if type(edge) is not int or edge not in (512, 1024):
                    raise VisionError('vision.size')
                # Decode the already-normalized JPEG, including the sampled strip for
                # animations. The gallery and any later query retain their originals.
                from PIL import Image

                with Image.open(io.BytesIO(pixels)) as image:
                    image.thumbnail((edge,edge), Image.Resampling.LANCZOS)
                    buffer = io.BytesIO()
                    image.save(buffer, 'JPEG', quality=88)
                    pixels = buffer.getvalue()
                    mime = 'image/jpeg'
            if from_qq:
                if animated:
                    message['content'].insert(-1, {'type':'text','text':'One animated QQ image follows. Adjacent panels are successive sampled moments of this same scene, ordered left to right.'})
                if note := _qq_palette(pixels):
                    message['content'].insert(-1, {'type':'text', 'text':note})
            part.pop('vision_tokens', None)
            part['image_url'] = {'url':'data:'+mime+';base64,'+base64.b64encode(pixels).decode(), 'detail':'high'}
    return output


async def probe(cfg):
    """A content challenge, not merely 200 OK or unreliable /models metadata."""
    from urllib.parse import urlsplit
    try:
        url = urlsplit(cfg.get('url', ''))
        if url.scheme not in {'http','https'} or not url.hostname or url.username or url.password or url.query or url.fragment:
            raise ValueError()
        url.port
        if not cfg.get('model'): raise ValueError()
    except ValueError:
        return {'ok':False,'detail':'unconfigured'}
    from PIL import Image, ImageDraw, ImageFont

    code = ''.join(secrets.choice('23456789') for _ in range(6))
    image = Image.new('RGB',(360,100),'white')
    font = ImageFont.load_default(size=55)
    draw = ImageDraw.Draw(image)
    for index,digit in enumerate(code):
        draw.text((25+50*index,12),digit,fill='black',font=font)
    out = io.BytesIO();image.save(out,'PNG')
    # Local reasoning models include hidden tokens in the completion budget.
    # Leave room for the six visible digits without a second billable request.
    payload = {'model':cfg['model'],'stream':False,'max_tokens':1024,
               'messages':[{'role':'user','content':[{'type':'text','text':'Read the six digits in this image. Reply only with those digits.'},
               {'type':'image_url','image_url':{'url':'data:image/png;base64,'+base64.b64encode(out.getvalue()).decode()}}]}]}
    try:
        apply_thinking(cfg, payload)
        if uses_realtime(cfg['url']):
            content = (await realtime_probe(cfg, payload, 30))['content']
        else:
            async with httpx.AsyncClient(timeout=30,trust_env=False,follow_redirects=False) as client:
                response = await client.post(cfg['url'].rstrip('/')+'/v1/chat/completions',json=payload,
                           headers={'Authorization':'Bearer '+cfg['key']} if cfg.get('key') else {})
            if response.status_code != 200: return {'ok':False,'detail':f'HTTP {response.status_code}'}
            result = response.json()
            if not isinstance(result, dict) or result.get('error') is not None:
                return {'ok':False,'detail':'invalid response'}
            choice = result['choices'][0]
            if not isinstance(choice, dict) or choice.get('finish_reason', 'stop') != 'stop':
                return {'ok':False,'detail':'not verified'}
            content = choice['message']['content']
        if not isinstance(content,str) or content.strip() != code:
            return {'ok':False,'detail':'not verified'}
        schema()
        with db.tx() as c:
            c.execute('INSERT OR REPLACE INTO vision_proofs VALUES(?,?)',(fingerprint(cfg),time.time()))
        return {'ok':True,'detail':'verified'}
    except httpx.TimeoutException: return {'ok':False,'detail':'timeout'}
    except httpx.HTTPError: return {'ok':False,'detail':'unreachable'}
    except (ValueError,KeyError,IndexError,TypeError,LlmError): return {'ok':False,'detail':'invalid response'}


def qq_images(incoming, fetch_media, failures=None):
    """Fetch only the current event. A video strip uses one of the existing image slots."""
    elements = [ref for ref in json.loads(incoming['attachments']) if isinstance(ref, dict)]
    include_video = any(item.get('kind') == 'video' for item in elements) and enabled()
    refs = [item for item in elements if item.get('kind') == 'image' or
            (include_video and item.get('kind') == 'video')]
    if not refs: return []
    from . import run_context
    from .run_context import CoordinationError
    from ..core.plugin_host import HostError
    with run_context.audience_scope(incoming['audience']):
        schema()
        cached = db.query('''SELECT r.image_id,json_extract(v.scope,'$.elementId') AS element
                             FROM run_images r LEFT JOIN vision_images v ON r.image_id=v.id
                             WHERE r.run_id=? ORDER BY r.rowid''', (incoming['run_id'],))
        # Legacy bindings or a user's deletion have no usable element reference.
        # Keep their previous result; never reconstruct a deliberately deleted image.
        if any(not row['element'] for row in cached):
            return [item['id'] for item in for_run(incoming['run_id']) if not item.get('unavailable')]
        by_element = {row['element']: row['image_id'] for row in cached}
        ids = []
        videos = 0
        for ref in refs:
            try:
                video = ref['kind'] == 'video'
                if video:
                    if videos >= 2 or len(ids) >= MAX_COUNT or ref.get('size', 0) > MAX_BYTES:
                        continue
                    videos += 1
                if ref['elementId'] in by_element:
                    image = metadata(by_element[ref['elementId']], incoming['audience'])
                    ids.append(image['id'])
                    continue
                result = fetch_media({
                    'peerId':incoming['peer_id'], 'messageId':ref.get('messageId') or incoming['raw_external_id'], 'elementId':ref['elementId']})['result']
                raw = base64.b64decode(result['dataBase64'], validate=True)
                scope = {'source': 'qq', 'accountId': incoming['account_id'], 'selfId': incoming['self_id'],
                         'peerId': incoming['peer_id'], 'elementId': ref['elementId']}
                if 'sender_id' in incoming.keys() and incoming['sender_id']:
                    scope['senderId'] = incoming['sender_id']
                if video:
                    from .qq_video import sample_mp4
                    if result.get('kind') != 'video' or result.get('mime') != 'video/mp4':
                        raise VisionError('video.format')
                    info = sample_mp4(raw)
                    scope['video'] = {key: info[key] for key in ('duration', 'sampleSeconds')}
                    raw = info['thumbnail']
                check_media_scope(scope, incoming['audience'])
                image = store(raw, audience=incoming['audience'], scope=scope)
                bind(incoming['run_id'], [image['id']], incoming['audience'])
                phone_events.changed("conversation")
                ids.append(image['id'])
            except (ValueError, HostError, CoordinationError, KeyError, TypeError, OSError) as error:
                if failures is not None:
                    reason = {
                        'video.format': 'The QQ video was unavailable or used an unsupported format.',
                        'vision.format': 'The fetched file was corrupt or in an unsupported image format.',
                        'vision.size': 'The image exceeded the file or pixel limit.',
                        'vision.libraryFull': 'Image storage was full.',
                        'vision.unavailable': 'The saved image is no longer accessible in this conversation.',
                        'PEER_UNVERIFIED': 'QQ could not locate this image element in the current conversation.',
                        'FORBIDDEN': 'The current QQ account has no access to this image.',
                        'TIMEOUT': 'QQ did not finish downloading the image in time.',
                        'PROVIDER_REJECTED': 'QQ could not supply a readable copy of this image.',
                    }.get(str(error), 'The attachment could not be retrieved in this QQ session.')
                    if reason not in failures:
                        failures.append(reason)
                continue
        return ids


def attached_image_scope(image_id, audience):
    """Stored bytes are eligible only after admission to a recorded turn."""
    require_enabled()
    row = _row(image_id, audience)
    if not db.query("SELECT 1 FROM run_images WHERE image_id=? LIMIT 1", (image_id,)):
        raise VisionError("vision.unavailable")
    return json.loads(row["scope"])
