"""Owner-only phone projections of the existing inbox/ledger; no execution surface."""

from ..core import db
from .social import social
from . import im_phone, qq_names, phone_events, phone_history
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


def _activity(hint, registry, apps, *, previous=False):
    if not hint:
        return None
    source = hint.get("toolSource") or hint["source"]
    if hint["source"] not in {"meeting", "qq", "virtual"}:
        return im_phone.activity(registry, hint)
    if previous and not any(a["provider"] == source and a["enabled"] for a in apps):
        return None
    activity = dict(hint)
    rows = db.query("SELECT peer_id FROM inbox WHERE source=? AND run_id=? AND im_event IS NULL",
                    (hint["source"], hint["runId"]))
    if rows and not (previous and hint.get("peerId")):
        activity["peerId"] = rows[0]["peer_id"]
    return activity


def _draft(app, selected, peer, apps, activity):
    with runtime.condition:
        current = runtime.phone_draft
    if not current or not peer:
        return None
    if app == "momo-qq" and any(a["provider"] == "qq" and a["enabled"] for a in apps):
        rows = db.query("SELECT peer_id,self_id,account_id FROM inbox WHERE source='qq' AND run_id=?",
                        (current["runId"],))
        if not rows or rows[0]["peer_id"] != peer or rows[0]["self_id"] != selected["accountKey"]:
            return None
        binding = social.native_restore_binding()
        if not binding or rows[0]["account_id"] != binding["accountId"] or rows[0]["self_id"] != binding["expectedSelfId"]:
            return None
    elif not (activity and app == "im-" + selected["accountKey"] and activity.get("accountId") == selected["accountKey"]
              and current["runId"] == activity.get("runId") and activity.get("peerId") == peer):
        return None
    with runtime.condition:
        if runtime.phone_draft is current:
            return {key: current[key] for key in ("runId", "segmentId", "text", "phase")}
    return None


def snapshot(peer=None, before=None, app="momo-qq", *, before_send=None, policy_revision=None):
    # A change during this read invalidates it, even if only the last SQL query saw it.
    version = phone_events.version()
    apps, total, selected = [], 0, None
    for app_id, reader in list(_providers.items()):
        if app_id == app == "momo-qq" and before_send is not None:
            view = reader(peer, before, before_send)
        else:
            view = reader(peer if app_id == app else None, before if app_id == app else None)
        apps.extend(view["apps"])
        total += view["pending"]
        if app_id == app:
            selected = view
    registry = im_phone.accounts()
    tiles, page = im_phone.read(registry, app, peer, before, policy_revision)
    selected = page or selected or {"accountKey": "", "conversations": [], "messages": [], "operations": [],
                                    "hasMore": False, "nextBefore": None}
    hint = selected["activity"] if "activity" in selected else runtime.snapshot()["activity"]
    activity = _activity(hint, registry, apps)
    last = _activity(runtime.phone_activity(), registry, apps, previous=True)
    if page and policy_revision is not None and selected["policyRevision"] != policy_revision:
        activity = last = None
    draft = _draft(app, selected, peer, apps, activity) if before is None else None
    if registry and registry != im_phone.accounts():
        # A grant may have changed while reading names or an older page. One
        # invalidated frame is cheaper and safer than returning revoked data.
        tiles = []
        if page:
            selected = {"accountKey": "", "conversations": [], "messages": [], "operations": [],
                        "hasMore": False, "nextBefore": None}
        activity = last = draft = None
    return {**selected, **version, "apps": apps + tiles, "pending": total + sum(t["pending"] for t in tiles),
            "activity": activity, "lastActivity": last, "draft": draft}
