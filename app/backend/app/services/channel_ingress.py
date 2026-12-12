"""Map channel events to the durable inbox, and reconstruct a scoped QQ input."""

import json
import threading
import uuid

from ..core.plugin_host import HostError
from .social import social
from .plugin_context import validate_plugin_context


def record_qq(data, enqueue):
    """Return a newly admitted group review candidate, if any."""
    message = social.authorize_event(data)
    if not message:
        return None
    row = enqueue(
        message["source"], message["accountId"], message["externalMessageId"], message["text"],
        peer_id=message["peerId"], sender_id=message["senderId"], self_id=message["selfId"],
        audience=message["audience"], policy_revision=str(message["policyRevision"]),
        attachments=message.get("attachments", []), display_text=message.get("displayText"),
        qq_metadata=message["qqMetadata"],
        observed=message["conversationKind"] == "group" and not message["allowReply"],
    )
    return row if row["acceptedNew"] and message["reviewGroupRelevance"] else None


def acknowledge_qq(data, request):
    """The host reader also handles RPC results. Never wait for its own ACK there."""
    def ack():
        try:
            request("channels.ack", {key: data[key] for key in ("pluginId", "accountId", "inboxId")})
        except (HostError, KeyError):
            pass

    threading.Thread(target=ack, name="momo-ingress-ack", daemon=True).start()


def record_virtual(data, enqueue):
    external_id = data.get("externalMessageId") or data.get("messageId") or uuid.uuid4().hex
    enqueue("virtual", data.get("accountId", "default"), external_id, data.get("text", ""))


def qq_event(row):
    group = row["peer_id"].startswith("group:")
    return {
        **json.loads(row["qq_metadata"]), "source": "qq", "accountId": row["account_id"],
        "peerId": row["peer_id"], "senderId": row["sender_id"], "selfId": row["self_id"],
        "conversationKind": "group" if group else "private", "groupId": row["peer_id"][6:] if group else None,
        "externalMessageId": row["raw_external_id"], "text": row["text"], "policyRevision": int(row["policy_revision"] or 0),
        "attachments": json.loads(row["attachments"]),
    }


def review_group(row, *, still_current):
    """Identify a relevant live group message before requesting a queue slot."""
    from . import qq_group_relevance

    event = qq_event(row)
    current = social.authorize_event(event)
    if not current or not current["reviewGroupRelevance"]:
        return None

    def allowed():
        if not still_current():
            return False
        latest = social.authorize_event(event)
        return bool(latest and latest["reviewGroupRelevance"] and latest["audience"] == row["audience"])

    if qq_group_relevance.relevant(row, self_quote=current["quotesSelf"], still_allowed=allowed):
        return event
    return None


def allowed_group_reply(event, audience):
    latest = social.authorize_event(event, group_relevant=True)
    return bool(latest and latest["allowReply"] and latest["audience"] == audience)


class QQReplyScope:
    """Keep the original sender and conversation for every fresh authorization check."""

    def __init__(self, row):
        self.event = qq_event(row)
        self.audience = row["audience"]
        self.group_relevant = bool(row["group_relevant"])
        self.policy_revision = row["policy_revision"]

    def authorization(self):
        current = social.authorize_event(self.event, group_relevant=self.group_relevant)
        if current and current["allowReply"] and current["audience"] == self.audience:
            return current
        return None

    def prompt_context(self, fetch_context):
        current = self.authorization()
        if not current:
            return None
        try:
            context = fetch_context({
                "pluginId": current["pluginId"], "source": "qq",
                "accountId": self.event["accountId"], "peerId": self.event["peerId"],
                "policyRevision": int(self.policy_revision),
            })
            validate_plugin_context(context, "qq")
            return context
        except (HostError, ValueError, TypeError):
            return None
