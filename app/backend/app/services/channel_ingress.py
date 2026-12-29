"""Map channel events to the durable inbox, and reconstruct a scoped QQ input."""

import json
import logging
import threading
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from itertools import groupby
from types import MethodType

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


# Text adapters stop retrying an attempt after the SDK ACK window. Keep a
# failed first frame at the front for that window only. QQ owns its own retry
# sequence and may legitimately retry the same identifier much later.
IM_ACK_SECONDS = 2.0


@dataclass(frozen=True)
class _Frame:
    data: dict
    deadline: float


@dataclass(eq=False)
class _Channel:
    request: Callable
    channel_id: str | None
    source: str
    pending: dict[str, _Frame] = field(default_factory=dict)
    gap: tuple[str, float] | None = None
    worker: threading.Thread | None = None

    def owns(self, request):
        return same_port(self.request, request)


def same_port(original, request):
    # A fresh host.request lookup creates a new method object each time.
    return original is request or (
        isinstance(request, MethodType) and isinstance(original, MethodType)
        and request.__self__ is original.__self__ and request.__func__ is original.__func__
    )


class _Workers:
    """Shutdown joins all writers against the original single timeout."""

    def __init__(self, workers):
        self.workers = workers

    def join(self, timeout=None):
        deadline = None if timeout is None else time.monotonic() + timeout
        for worker in self.workers:
            if worker is not threading.current_thread():
                worker.join(None if deadline is None else max(0, deadline - time.monotonic()))


def _opaque(value):
    if type(value) is not str or not 0 < len(value) <= 200 or value.strip() != value:
        return False
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        return False
    try:
        return len(value.encode("utf-16-le")) <= 400
    except UnicodeEncodeError:
        return False


class ChannelInbox:
    """One bounded FIFO per trusted plugin and local account.

    Only the legacy QQ adapter can announce a new generation in a data frame.
    Every other source must bind to the original host port before admission.
    The recorder rechecks current() at its transaction boundary. No persistence
    or IPC runs under the inbox lock, including during a reconnect.
    """

    LIMIT = 128
    ACK_STATUSES = frozenset(("committed", "ignored", "duplicate"))

    def __init__(self, record):
        self._record = record
        self._condition = threading.Condition()
        self._channels: dict[tuple[str, str], _Channel] = {}
        self._running: dict[threading.Thread, _Channel] = {}
        self._legacy_retired: dict[str, set[str]] = {}
        self._explicit_qq: set[str] = set()

    @property
    def _pending(self):
        """Combined IDs for legacy backpressure diagnostics only."""
        with self._condition:
            return {i for channel in self._channels.values() for i in channel.pending}

    def bind(self, plugin_id, account_id, channel_id, request, *, source=None):
        """Install one authenticated connection, preserving retries on a no-op bind."""
        if not callable(request) or not all(map(_opaque, (plugin_id, account_id, channel_id))):
            raise ValueError("Invalid inbox binding")
        if source is None:
            source = plugin_id.removeprefix("momo-")
        if not _opaque(source) or source in {"meeting", "virtual"} or (source == "qq") != (plugin_id == "momo-qq"):
            raise ValueError("Invalid inbox source")
        with self._condition:
            if source == "qq":
                self._explicit_qq.add(account_id)
                self._legacy_retired.pop(account_id, None)
            self._replace((plugin_id, account_id), channel_id, request, source)

    def _replace(self, key, channel_id, request, source):
        prior = self._channels.get(key)
        if prior is not None:
            if prior.channel_id == channel_id and prior.owns(request) and prior.source == source:
                return prior
            self._retire(key)
        channel = self._channels[key] = _Channel(request, channel_id, source)
        return channel

    def _retire(self, key):
        channel = self._channels.pop(key)
        if channel.source == "qq" and channel.channel_id is not None and key[1] not in self._explicit_qq:
            self._legacy_retired.setdefault(key[1], set()).add(channel.channel_id)
        channel.pending.clear()
        channel.worker = None
        self._condition.notify_all()

    def withdraw(self, plugin_id=None, account_id=None, channel_id=None):
        """Revoke one generation, or all on teardown. Join outside the coordinator lock."""
        with self._condition:
            if plugin_id is None and account_id is None and channel_id is None:
                for key in list(self._channels):
                    self._retire(key)
                workers = list(self._running)
            else:
                key = (plugin_id, account_id)
                channel = self._channels.get(key)
                if not channel or (channel_id is not None and channel.channel_id != channel_id):
                    return None
                self._retire(key)
                workers = [w for w, owner in self._running.items() if owner is channel]
        return _Workers(workers) if workers else None

    def _resolve(self, key, request, channel_id, source):
        plugin, account = key
        channel = self._channels.get(key)
        if channel and (not channel.owns(request) or channel.source != source):
            return None
        if channel and channel.channel_id == channel_id:
            return channel
        if plugin != "momo-qq" or source != "qq" or account in self._explicit_qq:
            return None
        # Host generations are random, not sortable. A retired ID must never
        # steal the next queue, and an unversioned frame cannot downgrade it.
        retired = self._legacy_retired.get(account, ())
        if channel_id in retired or (channel_id is None and (channel or retired)):
            return None
        return self._replace(key, channel_id, request, source)

    def submit(self, data, request):
        """Queue without waiting for a write. The host retains originals until ACK."""
        if not isinstance(data, dict) or not callable(request):
            return False
        plugin, account, inbox_id = (data.get(key) for key in ("pluginId", "accountId", "inboxId"))
        channel_id = data.get("channelId")
        if not all(map(_opaque, (plugin, account, inbox_id))) or (channel_id is not None and not _opaque(channel_id)):
            return False
        key = (plugin, account)
        source = data.get("source", "qq" if plugin == "momo-qq" and channel_id is None else None)
        with self._condition:
            channel = self._resolve(key, request, channel_id, source)
            if not channel or inbox_id in channel.pending:
                return False
            now = time.monotonic()
            deadline = float("inf") if channel.source == "qq" else now + IM_ACK_SECONDS
            if channel.gap:
                blocked, until = channel.gap
                if blocked == inbox_id:
                    deadline = until  # Retries do not extend the original attempt.
                elif now < until:
                    return False
            if len(channel.pending) >= self.LIMIT:
                channel.gap = (inbox_id, deadline)
                return False
            channel.gap = None
            channel.pending[inbox_id] = _Frame(dict(data), deadline)
            if channel.worker is None:
                worker = threading.Thread(target=lambda: self._drain(worker, channel, key),
                                          name="momo-channel-ingress", daemon=True)
                self._running[worker] = channel
                channel.worker = worker
                try:
                    worker.start()
                except RuntimeError:
                    self._running.pop(worker)
                    channel.worker = None
                    channel.pending.clear()
                    channel.gap = (inbox_id, deadline)
                    return False
            self._condition.notify_all()
            return True

    def _record_prefix(self, batch, legacy, current):
        committed = []
        for inbox_id, frame in batch:
            if not current():
                break
            try:
                status = self._record(frame.data, current)
            except InboxFull:
                break
            except Exception:
                # Exceptions can include a private message or credentials.
                logging.getLogger(__name__).warning("Channel inbox write deferred")
                break
            if not legacy and (type(status) is not str or status not in self.ACK_STATUSES):
                break
            committed.append((inbox_id, None if legacy else status))
        return committed

    def _drain(self, worker, channel, key):
        def current():
            with self._condition:
                return channel.worker is worker

        try:
            while current():
                with self._condition:
                    self._condition.wait_for(lambda: not current() or channel.pending, timeout=.1)
                    if not current() or not channel.pending:
                        if current():
                            channel.worker = None
                        return
                    self._condition.wait_for(lambda: not current() or len(channel.pending) >= self.LIMIT,
                                             timeout=.005)
                    batch = list(channel.pending.items())
                committed = self._record_prefix(batch, channel.source == "qq", current)
                with self._condition:
                    if not current():
                        return
                    if len(committed) < len(batch):
                        # The earliest declined ID blocks newer frames on this
                        # channel only. Its sender owns all redelivery buffers.
                        inbox_id, frame = batch[len(committed)]
                        channel.gap = (inbox_id, frame.deadline)
                        channel.pending.clear()
                    else:
                        for inbox_id, _ in committed:
                            del channel.pending[inbox_id]
                self._ack(channel, key, committed, current)
        finally:
            with self._condition:
                if current():
                    channel.worker = None
                self._running.pop(worker, None)

    @staticmethod
    def _ack(channel, key, committed, current):
        for status, group in groupby(committed, key=lambda item: item[1]):
            ids = [item[0] for item in group]
            args = {"pluginId": key[0], "accountId": key[1]}
            if channel.channel_id is not None:
                args["channelId"] = channel.channel_id
            if status is not None:
                args["status"] = status
            if len(ids) == 1:
                args["inboxId"] = ids[0]
            else:
                args["inboxIds"] = ids
            if not current():
                return
            try:
                channel.request("channels.ack", args)
            except Exception:
                # A lost ACK is not a lost commit. Let the host retry in order.
                return


QQInbox = ChannelInbox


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
