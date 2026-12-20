"""Map channel events to the durable inbox, and reconstruct a scoped QQ input."""

import json
import logging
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


class QQInbox:
    """Bounded serial persistence off the pipe that carries heartbeat replies.

    The channel retains the originals and retries missing ACKs in order. At
    capacity remember the first missing ID, so a later frame cannot take its
    slot. Never retain an overflow copy or wait for space on the reader.
    """

    LIMIT = 128

    def __init__(self, record):
        self._record = record
        self._condition = threading.Condition()
        self._pending = {}
        self._worker = None
        self._channel = None
        self._gap = None

    def submit(self, data, request):
        plugin, account, inbox_id = (data.get(key) for key in ("pluginId", "accountId", "inboxId"))
        if not all(isinstance(value, str) and 0 < len(value) <= 200 for value in (plugin, account, inbox_id)):
            return
        channel = (request, plugin, account, data.get("channelId"))
        with self._condition:
            if channel != self._channel:
                self.withdraw()
                self._channel = channel
            if inbox_id in self._pending or self._gap and self._gap != inbox_id:
                return
            if len(self._pending) >= self.LIMIT:
                self._gap = inbox_id
                return
            self._gap = None
            self._pending[inbox_id] = data
            if self._worker is None:
                worker = threading.Thread(target=lambda: self._drain(worker, channel),
                                          name="momo-qq-ingress", daemon=True)
                self._worker = worker
                worker.start()
            self._condition.notify()

    def withdraw(self):
        with self._condition:
            worker, self._worker = self._worker, None
            self._pending.clear()
            self._gap = self._channel = None
            self._condition.notify_all()
            return worker

    def _drain(self, worker, channel):
        request, plugin, account, channel_id = channel

        def current():
            with self._condition:
                return self._worker is worker

        try:
            while current():
                with self._condition:
                    if not self._pending:
                        self._condition.wait_for(lambda: not current() or self._pending, timeout=.1)
                    if not current() or not self._pending:
                        if current():
                            self._worker = None
                        return
                    self._condition.wait_for(lambda: not current() or len(self._pending) >= self.LIMIT, timeout=.005)
                    batch = list(self._pending.items())
                committed = []
                for inbox_id, data in batch:
                    if not current():
                        return
                    try:
                        self._record(data, current)
                    except InboxFull:
                        break
                    except Exception as error:
                        # Do not publish private payloads or ACK a failed write.
                        logging.getLogger(__name__).warning("QQ ingress deferred (%s)", type(error).__name__)
                        break
                    committed.append(inbox_id)
                with self._condition:
                    if not current():
                        return
                    if len(committed) < len(batch):
                        self._gap = batch[len(committed)][0]
                        self._pending.clear()
                    else:
                        for inbox_id in committed:
                            del self._pending[inbox_id]
                if committed:
                    args = {"pluginId": plugin, "accountId": account}
                    if channel_id is not None:
                        args["channelId"] = channel_id
                    if len(committed) == 1:
                        args["inboxId"] = committed[0]
                    else:
                        args["inboxIds"] = committed
                    try:
                        request("channels.ack", args)
                    except HostError:
                        pass  # A retry resolves against the same durable ID.
        finally:
            with self._condition:
                if current():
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
