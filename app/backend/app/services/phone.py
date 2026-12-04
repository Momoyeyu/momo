"""Owner-only phone projections of the existing inbox/ledger; no execution surface."""
import json

from ..core import db
from .social import social
from . import qq_names
from . import dialogue_input, message_display, mods
from .coordinator import runtime

PENDING = ('queued','held_focus','held_inactive','held_paused','held_interrupt','processing')



def _replies(run_id, account, identity, peer):
    # Read the segment and legacy projections in the same SQLite snapshot.
    # A receipt between two reads must not turn a segment into a legacy bubble.
    rows = db.query("""
        WITH segments AS (
            SELECT json_extract(payload,'$.segment.id') AS id,
                   json_extract(payload,'$.segment.text') AS text,
                   at, json_extract(payload,'$.segment.index') AS ordinal
            FROM outbox
            WHERE run_id=? AND status IN ('completed','delivered')
              AND json_extract(payload,'$.segment.presented')=1
              AND json_extract(payload,'$.accountId')=?
              AND json_extract(payload,'$.selfId')=? AND json_extract(payload,'$.peerId')=?
        ), legacy AS (
            SELECT COALESCE(NULLIF(display_text,''),text) AS text, at, seq
            FROM messages WHERE run_id=? AND role='assistant' AND visible=1 ORDER BY seq
        )
        SELECT id, text, at, ordinal FROM segments
        UNION ALL
        SELECT 'out:' || ?, group_concat(text,''), (SELECT at FROM legacy ORDER BY seq DESC LIMIT 1), 0
        FROM legacy WHERE NOT EXISTS (SELECT 1 FROM segments)
        HAVING count(*) > 0
        ORDER BY ordinal
    """, (run_id, account, identity, peer, run_id, run_id))
    return [{key: row[key] for key in ('id', 'text', 'at')} for row in rows]


def qq_snapshot(peer=None, before=None):
    runtime.schema()
    account = social.get('qq') if mods.integration_root('momo.qq') else None
    if not account or not account['enabled']:
        return {'apps':[], 'accountKey':'', 'pending':0, 'conversations':[], 'messages':[], 'operations':[], 'hasMore':False, 'nextBefore':None, 'activity':runtime.snapshot()['activity']}
    # Only the currently bound account; never merge a previous login's messages.
    identity = account.get('expectedSelfId') or ''
    clause = "source='qq' AND account_id=? AND self_id=?"
    params = (account['accountId'], identity)
    latest = db.query(f"SELECT peer_id,MAX(seq) AS newest,SUM(status IN ('queued','held_focus','held_inactive','held_paused','held_interrupt','processing')) AS pending FROM inbox WHERE {clause} GROUP BY peer_id ORDER BY newest DESC LIMIT 100",params) if identity else []
    conversations = {}
    for c in latest:
        row = db.query('SELECT * FROM inbox WHERE seq=?',(c['newest'],))[0]
        key=c['peer_id']
        latest_reply=db.query("SELECT m.run_id FROM messages m JOIN inbox i ON i.run_id=m.run_id WHERE i.source='qq' AND i.account_id=? AND i.self_id=? AND i.peer_id=? AND m.role='assistant' AND m.visible=1 ORDER BY m.seq DESC LIMIT 1",(*params,key))
        reply=_replies(latest_reply[0]['run_id'], *params, key) if latest_reply else []
        if reply and reply[-1]['at']<row['at']:reply=[]
        preview=reply[-1]['text'] if reply else message_display.incoming(row)
        details = json.loads(row["qq_metadata"])
        name = details.get("groupName") if key.startswith("group:") else details.get("remark") or details.get("nickname")
        conversations[key]={**({"name":name} if name else {}),'id':key,'kind':'group' if key.startswith('group:') else 'private','pending':int(c['pending']),'preview':preview[:120], '_at':reply[-1]['at'] if reply else row['at']}
    outgoing=[]
    if identity:
        for row in db.query("SELECT command_id,payload,at FROM outbox WHERE status IN ('completed','delivered') ORDER BY at DESC LIMIT 100"):
            payload=json.loads(row['payload'])
            if (payload.get('accountId')==account['accountId'] and payload.get('selfId')==identity
                and payload.get('displayText') and payload.get('peerId')):
                key=payload['peerId']
                existing=conversations.get(key)
                if not existing or row['at']>=existing['_at']:
                    conversations[key]={**(existing or {}),'id':key,'kind':'group' if key.startswith('group:') else 'private','pending':existing['pending'] if existing else 0,'preview':payload['displayText'][:120],'_at':row['at']}
                if key==peer and before is None:
                    outgoing.append({'id':row['command_id'],'text':payload['displayText'],'direction':'out','speaker':'momo','status':'delivered','at':row['at']})
    pending = db.query(f"SELECT COUNT(*) AS n FROM inbox WHERE {clause} AND status IN ('queued','held_focus','held_inactive','held_paused','held_interrupt','processing')",params)[0]['n'] if identity else 0
    selected = [dict(r) for r in db.query(f"SELECT * FROM inbox WHERE {clause} AND peer_id=? AND seq<? ORDER BY seq DESC LIMIT 31",(*params,peer,before if before is not None else 9223372036854775807))] if identity and peer else []
    page=selected[:30]
    visible = sorted(conversations.values(), key=lambda c:c['_at'], reverse=True)[:100]
    targets = ([peer] if peer else []) + [row["id"] for row in visible]
    if page and account.get('permissions') and social._scope_allowed(account, peer):
        targets.extend(row["sender_id"] for row in page if row["sender_id"])
    self_name, names = qq_names.cache.resolve(account, targets)
    missing = [(item["id"], "") for item in visible if not (item.get("name") or names.get(item["id"]))]
    if peer and not (conversations.get(peer, {}).get("name") or names.get(peer)):
        missing.append((peer, ""))
    for row in page:
        sender = row["sender_id"] or row["peer_id"]
        if not qq_names.private_name(names.get(sender), json.loads(row["qq_metadata"])):
            missing.append((row["peer_id"], sender))
    previous = qq_names.recorded_names(*params, missing)
    for item in visible:
        name = qq_names.conversation_name(item["id"], names, previous.get((item["id"], "")))
        if name:
            item["name"] = name
    recorded = previous.get((peer, "")) or (json.loads(page[0]["qq_metadata"]) if page else {})
    selected_name = (qq_names.conversation_name(peer, names, recorded)
                     or conversations.get(peer, {}).get("name")) if peer else None
    messages=[]
    for row in reversed(page):
        sender = row['sender_id'] or row['peer_id']
        details = json.loads(row["qq_metadata"])
        name = (qq_names.private_name(names.get(sender), details)
                or qq_names.private_name(None, previous.get((row["peer_id"], sender))))
        messages.append({**({"speakerName": name} if name else {}), 'id':row['id'],'text':message_display.incoming(row),'direction':'in','speaker':sender,'status':row['status'],'at':row['at'],**dialogue_input.media_for_run(row['run_id'])})
        messages.extend({**reply,'direction':'out','speaker':'momo','status':'delivered'}
                        for reply in _replies(row['run_id'], *params, row['peer_id']))
    messages.extend(reversed(outgoing))
    if self_name:
        for message in messages:
            if message["direction"] == "out":
                message["speakerName"] = self_name
    messages.sort(key=lambda m:m["at"])
    operations=[]
    if peer:
        for row in db.query('SELECT command_id,run_id,status,payload FROM outbox ORDER BY at DESC LIMIT 100'):
            payload=json.loads(row['payload'])
            if payload.get('accountId')==account['accountId'] and payload.get('peerId')==peer and payload.get('selfId')==identity:
                segment=payload.get('segment')
                operations.append({'id':row['command_id'],'status':row['status'],'action':payload.get('action',payload.get('method','')),
                                   **({'segmentId':segment['id'],'runId':row['run_id']} if segment else {})})
    return {'apps':[{'id':'momo-qq','provider':'qq','name':'QQ','enabled':account['enabled'],'pending':int(pending)}],
            'accountKey':identity,'pending':int(pending),
            **({'selfNickname':self_name} if self_name else {}), **({'conversationName':selected_name} if selected_name else {}),
            'conversations':[{k:v for k,v in c.items() if k!='_at'} for c in visible], 'messages':messages,
            'operations':operations[:10], 'hasMore':len(selected)>30,
            'nextBefore':page[-1]['seq'] if len(selected)>30 else None,
            'activity':runtime.snapshot()['activity']}



def qq_friend(peer):
    """One explicitly requested friend card under the local phone API."""
    from ..core.plugin_host import HostError
    from .social import SocialError
    from .social_actions import _id, friend_result

    peer = _id(peer, 'friend number')
    def binding():
        account = social._account("qq")
        if (not mods.integration_root("momo.qq") or not account["enabled"] or account.get("quarantined")
            or not account["permissions"]["receive"] or not social._peer_allowed(account, peer)
            or peer == account["expectedSelfId"] or not runtime.host):
            raise SocialError("QQ friend profile is unavailable")
        return runtime.host, (account["accountId"], account["expectedSelfId"], account["policyRevision"])

    host, scope = binding()
    try:
        result = host.request("channels.friendProfile", dict(zip(("accountId", "selfId", "policyRevision"), scope)) | {"peerId": peer}, timeout=6)
    except HostError as error:
        raise SocialError("QQ could not confirm this friend") from error
    if binding() != (host, scope):
        raise SocialError("QQ account or permission changed")
    return friend_result(result, peer)


# Reviewed extensions register a projection reader; this registry never executes
# actions or grants permissions. Disposal removes the tile and its projections.
_providers = {}
def register_app(app_id, reader):
    if app_id in _providers: raise ValueError('Duplicate phone app')
    _providers[app_id] = reader
    def dispose():
        if _providers.get(app_id) is reader: _providers.pop(app_id, None)
    return dispose

register_app('momo-qq', qq_snapshot)

def snapshot(peer=None, before=None, app='momo-qq'):
    apps=[]; total=0; selected=None
    for app_id, reader in list(_providers.items()):
        view=reader(peer if app_id==app else None,before if app_id==app else None)
        apps.extend(view['apps']); total+=view['pending']
        if app_id==app: selected=view
    selected=selected or {'accountKey':'','conversations':[],'messages':[],'operations':[],'hasMore':False,'nextBefore':None,'activity':runtime.snapshot()['activity']}
    activity=selected['activity']
    if activity:
        activity=dict(activity)
        rows=db.query('SELECT peer_id FROM inbox WHERE run_id=?',(activity['runId'],))
        if rows: activity['peerId']=rows[0]['peer_id']
        elif runtime.activity and runtime.activity.get('peerId'):activity['peerId']=runtime.activity['peerId']
    last=runtime.phone_activity()
    if last:
        source=last.get('toolSource') or last['source']
        if not any(a['provider']==source and a['enabled'] for a in apps):
            last=None
        else:
            rows=db.query('SELECT peer_id FROM inbox WHERE run_id=?',(last['runId'],))
            if rows and not last.get('peerId'):last['peerId']=rows[0]['peer_id']
    draft=None
    with runtime.condition:
        current=runtime.phone_draft
    if current and before is None and app=='momo-qq' and any(a['provider']=='qq' and a['enabled'] for a in apps):
        rows=db.query("SELECT peer_id,self_id,account_id FROM inbox WHERE run_id=?",(current['runId'],))
        if rows and rows[0]['peer_id']==peer and rows[0]['self_id']==selected['accountKey']:
            binding = social.native_restore_binding()
            if binding and rows[0]['account_id']==binding['accountId'] and rows[0]['self_id']==binding['expectedSelfId']:
                with runtime.condition:
                    if runtime.phone_draft is current:
                        draft=dict(current)
    return {**selected,'apps':apps,'pending':total,'activity':activity,'lastActivity':last,'draft':draft}
