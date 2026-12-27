"""Owner-only phone projections of the existing inbox/ledger; no execution surface."""

from ..core import db
from .social import social
from . import qq_names, phone_events, phone_history
from . import dialogue_input, message_display, mods
from .coordinator import runtime

def _replies(run_id, account, identity, peer):
    return phone_history.replies_for_runs(account, identity, {run_id: peer}).get(run_id, [])


def qq_snapshot(peer=None, before=None, before_send=None):
    """Build a single account's phone view and resolve its names outside the database."""
    runtime.schema()
    account = social.get("qq") if mods.integration_root("momo.qq") else None
    if not account or not account["enabled"]:
        return {"apps": [], "accountKey": "", "pending": 0, "conversations": [], "messages": [],
                "operations": [], "hasMore": False, "nextBefore": None, "activity": runtime.snapshot()["activity"]}
    identity = account.get("expectedSelfId") or ""
    history = phone_history.read(account["accountId"], identity, peer, before, before_send)
    targets = ([peer] if peer else []) + [item["id"] for item in history.conversations]
    if history.page and account.get("permissions") and social._scope_allowed(account, peer):
        targets.extend(row["sender_id"] for row in history.page if row["sender_id"])
    self_name, names = qq_names.cache.resolve(account, targets)
    previous = qq_names.recorded_names(account["accountId"], identity, history.missing_names(names, peer))

    def title(key):
        return (qq_names.conversation_name(key, names, history.details.get(key))
                or qq_names.conversation_name(key, names, previous.get((key, ""))))

    for item in history.conversations:
        name = title(item["id"])
        if name:
            item["name"] = name
    selected_name = title(peer) if peer else None
    messages = []
    media = dialogue_input.media_for_runs([row["run_id"] for row in history.page])
    # Public settings omit the legacy audience key. Resolve the private
    # policy once, after name lookups, only for pages that contain quotes.
    policy = social._account("qq") if any(row["metadata"].get("forwardPreview") for row in history.page) else None
    for row in reversed(history.page):
        sender = row["sender_id"] or row["peer_id"]
        name = (qq_names.private_name(sender, names.get(sender), row["metadata"])
                or qq_names.private_name(sender, names.get(sender), previous.get((row["peer_id"], sender))))
        messages.append({
            "id": row["id"], "text": message_display.incoming(row), "direction": "in",
            "speaker": sender, "status": row["status"], "at": row["at"],
            **message_display.labels(row["metadata"], row=row, account=policy),
            **({"speakerName": name} if name else {}), **media.get(row["run_id"], {}),
        })
        messages.extend({**reply, "direction": "out", "speaker": "momo", "status": "delivered"}
                        for reply in history.replies.get(row["run_id"], ()))
    messages.extend(reversed(history.outgoing))
    if self_name:
        for message in messages:
            if message["direction"] == "out":
                message["speakerName"] = self_name
    messages.sort(key=lambda message: message["at"])
    return {
        "apps": [{"id": "momo-qq", "provider": "qq", "enabled": True, "name": "QQ", "pending": history.pending}],
        "accountKey": identity, "pending": history.pending,
        **({"selfNickname": self_name} if self_name else {}),
        **({"conversationName": selected_name} if selected_name else {}),
        "conversations": history.conversations, "messages": messages, "operations": history.operations,
        "hasMore": history.next_before is not None, "nextBefore": history.next_before,
        **({"nextOutgoing": history.next_outgoing} if history.next_outgoing else {}),
        "activity": runtime.snapshot()["activity"],
    }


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
_providers = {"momo-qq": qq_snapshot}
def register_app(app_id, reader):
    if app_id in _providers: raise ValueError('Duplicate phone app')
    _providers[app_id] = reader
    phone_events.changed("account")
    def dispose():
        if _providers.get(app_id) is reader:
            _providers.pop(app_id)
            phone_events.changed("account")
    return dispose

def snapshot(peer=None, before=None, app='momo-qq', *, before_send=None):
    # A change during this read invalidates it, even if only the last SQL query saw it.
    version = phone_events.version()
    apps=[]; total=0; selected=None
    for app_id, reader in list(_providers.items()):
        if app_id == app == 'momo-qq' and before_send is not None:
            view = reader(peer, before, before_send)
        else:
            view = reader(peer if app_id == app else None, before if app_id == app else None)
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
    return {**selected, **version, 'apps':apps,'pending':total,'activity':activity,'lastActivity':last,'draft':draft}
