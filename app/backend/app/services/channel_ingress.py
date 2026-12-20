"""Map channel events to the durable inbox, and reconstruct a scoped QQ input."""

import json
import threading
import uuid

from ..core.plugin_host import HostError
from .run_context import CoordinationError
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


class InboxFull(CoordinationError):
    """The host retains this message until a durable slot is available."""


class InboxAcks:
    """One short-lived writer per host. Keep only IDs of committed/declined events.

    The pipe reader delivers both events and RPC results. Waiting there would
    deadlock. Missing ACKs can safely be retried by the host using the same ID.
    """

    def __init__(self):
        self._condition = threading.Condition()
        self._pending = {}
        self._worker = None
        self._generation = 0

    def submit(self, data, request):
        try:
            key = (request, data["pluginId"], data["accountId"], data["inboxId"])
        except KeyError:
            return
        if not all(isinstance(value, str) and 0 < len(value) <= 200 for value in key[1:]):
            return
        with self._condition:
            if len(self._pending) >= 4096:
                return
            self._pending[key] = None
            if self._worker is None:
                generation = self._generation
                self._worker = threading.Thread(target=lambda: self._drain(generation),
                                                name="momo-ingress-ack", daemon=True)
                self._worker.start()
            self._condition.notify()

    def withdraw(self):
        with self._condition:
            worker, self._worker = self._worker, None
            self._generation += 1
            self._pending.clear()
            self._condition.notify_all()
            return worker

    def _drain(self, generation):
        with self._condition:
            if generation != self._generation:
                return
            worker = self._worker
        try:
            while True:
                with self._condition:
                    if not self._pending:
                        self._condition.wait_for(lambda: self._worker is not worker or self._pending, timeout=0.1)
                    if self._worker is not worker:
                        return
                    if not self._pending:
                        self._worker = None
                        return
                    self._condition.wait_for(lambda: self._worker is not worker or len(self._pending) >= 128,
                                             timeout=0.005)
                    if self._worker is not worker:
                        return
                    request, plugin, account, _ = next(iter(self._pending))
                    batch = []
                    for item in self._pending:
                        if item[:3] != (request, plugin, account) or len(batch) == 128:
                            break
                        batch.append(item)
                    for item in batch:
                        del self._pending[item]
                ids = [item[3] for item in batch]
                args = {"pluginId": plugin, "accountId": account}
                if len(ids) == 1:
                    args["inboxId"] = ids[0]
                else:
                    args["inboxIds"] = ids
                try:
                    request("channels.ack", args)
                except HostError:
                    pass
        finally:
            with self._condition:
                if self._worker is worker:
                    self._worker = None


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
