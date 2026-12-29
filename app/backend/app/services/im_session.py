"""Lifecycle of reviewed IM adapters. Never wait for host IPC under the session lock."""
from __future__ import annotations

from dataclasses import dataclass
import json
import uuid

from pydantic import ValidationError

from ..contracts import im
from ..contracts.errors import HostError
from ..core import db
from . import delivery_ledger, im_accounts, im_identity, phone_events
from .im_accounts import accounts, IMError
from .run_context import CoordinationError


# One namespace for blocking, listing and closing an unresolved write. Never
# let a restored row from another tenant block a slot that cannot inspect it.
_OPERATIONS = """json_extract(payload,'$.deliveryId') IS NOT NULL
    AND json_extract(payload,'$.method')='channels.send'
    AND json_extract(payload,'$.source')=:provider AND json_extract(payload,'$.accountId')=:accountId
    AND json_extract(payload,'$.pluginId')=:pluginId AND json_extract(payload,'$.selfId')=:selfId
    AND json_extract(payload,'$.appId')=:appId AND json_extract(payload,'$.tenantId')=:tenantId"""


def _channel(binding):
    return {key: binding[key] for key in ("pluginId", "accountId", "channelId")}


def _public_state(message):
    status = message.get("status") if isinstance(message, dict) else None
    if not isinstance(status, str) or status not in im_accounts.STATUSES:
        return {"status": "attention_required", "code": "CONNECTION_FAILED"}
    result = {"status": status}
    code = message.get("code")
    if code:
        result["code"] = code if isinstance(code, str) and code in im_accounts.CODES else "CONNECTION_FAILED"
    return result


@dataclass
class Connection:
    account: dict
    descriptor: dict
    binding: dict
    host: object
    health: dict
    activation: int = 0
    authorized_run: str | None = None
    unresolved: bool = False

    def current(self, event):
        return (event.binding() == self.binding and self.health["status"] == "connected" and not self.unresolved
                and im_identity.permits(self.account, self.descriptor["capabilities"], event))


@dataclass(frozen=True)
class IMReplyScope:
    event: im.IMIncoming
    channel: IMSession
    activation: int

    def authorization(self):
        return self.channel.authorizes(self.event, activation=self.activation)


def _closed(host):
    flag = getattr(host, "closed", None)
    return flag is True or getattr(flag, "is_set", lambda: False)() is True


class IMSession:
    """Isolation is per slot. A failed login must never stop a different application."""

    def __init__(self, owner):
        self.owner = owner
        self._live: dict[str, Connection] = {}
        self._failed: dict[str, dict] = {}
        self._stopping: dict[str, Connection] = {}

    def _host(self):
        session = self.owner
        if (not session.host or _closed(session.host) or not session.started
                or session.restoring or session.closed.is_set()):
            raise IMError("CONNECTION_FAILED")
        return session.host

    def _current(self, connection):
        return (connection.host is self.owner.host and not _closed(connection.host)
                and not self.owner.closed.is_set() and not self.owner.restoring
                and self._live.get(connection.account["accountId"]) is connection)

    def status(self, account):
        with self.owner.condition:
            slot = account["accountId"]
            connection = self._live.get(slot)
            if (connection and self._current(connection) and connection.account["provider"] == account["provider"]
                    and connection.account["policyRevision"] == account["policyRevision"]):
                if connection.unresolved and connection.health["status"] == "connected":
                    return {"status": "attention_required", "code": "OUTCOME_UNKNOWN"}
                return dict(connection.health)
            return self._failed.get(slot, {})

    def report(self, data):
        """The host reader may report a stale success even after a new login."""
        if not isinstance(data, dict) or not isinstance(data.get("accountId"), str):
            return
        with self.owner.condition:
            connection = self._live.get(data["accountId"])
            if not connection or not self._current(connection):
                return
            required = _channel(connection.binding)
            if (any(data.get(key) != value for key, value in required.items())
                    or any(key in data and data[key] != value for key, value in connection.binding.items())):
                return
            health = _public_state(data)
            if data.get("actualSelfId", connection.binding["selfId"]) != connection.binding["selfId"]:
                health = {"status": "identity_mismatch", "code": "IDENTITY_MISMATCH"}
            if connection.health["status"] in {"identity_mismatch", "attention_required"}:
                return
            if connection.health["status"] == "connected" and health["status"] != "connected":
                connection.activation += 1
                connection.authorized_run = None
                delivery_ledger.suspend_im(connection.binding)
            connection.health = health
            if health["status"] == "connected" and not connection.unresolved:
                self._release(connection)
            self.owner.condition.notify_all()
        phone_events.changed("account")

    def _detach(self, slot):
        """Caller holds the scheduling lock. Late events cannot renew a retired lane."""
        self._failed.pop(slot, None)
        current = self._live.pop(slot, None)
        if current is not None:
            self.owner.qq_inbox.withdraw(current.binding["pluginId"], slot, current.binding["channelId"])
            self._stopping[slot] = current
            if self.owner.activity and self.owner.activity.get("accountId") == slot and (
                    self.owner.activity["source"] == current.binding["source"]):
                self.owner.phone_draft = None
            self.owner.condition.notify_all()
        return self._stopping.get(slot)

    def _close(self, connection):
        if connection is None:
            return
        slot = connection.binding["accountId"]
        try:
            result = connection.host.request("channels.disconnect", _channel(connection.binding))
        except HostError:
            result = None
        with self.owner.condition:
            if self._stopping.get(slot) is not connection:
                return
            if not isinstance(result, dict) or result.get("stopped") is not True:
                self._failed[slot] = {"status": "attention_required", "code": "CONNECTION_FAILED"}
                raise IMError("CONNECTION_FAILED")
            self._stopping.pop(slot)
            self._failed.pop(slot, None)
        phone_events.changed("account")

    def reset(self):
        """Called on host shutdown. Do not change what the player configured."""
        with self.owner.condition:
            for slot in list(self._live):
                self._detach(slot)
            self._failed.clear()
            self._stopping.clear()

    def close_for_restore(self):
        """Release the old host routes before replacing SQLite; keep the private registration."""
        with self.owner.condition:
            for slot in list(self._live):
                self._detach(slot)
            retired = tuple(self._stopping.values())
        for connection in retired:
            self._close(connection)

    def forget_mod(self, mod_id):
        """The mod host owns transport teardown. Drop only this mod's grants."""
        with self.owner.condition:
            for slot, connection in list(self._live.items()):
                if connection.descriptor["modId"] == mod_id:
                    self._detach(slot)
            for slot, connection in list(self._stopping.items()):
                if connection.descriptor["modId"] == mod_id:
                    self._stopping.pop(slot)
            for row in accounts.forget_mod(mod_id):
                delivery_ledger.retire_im_work(row["provider"], row["accountId"])

    def credentials(self, descriptor, form):
        if isinstance(form, im.IMClear):
            return self.change(descriptor, form, enable=False)
        form = accounts.registration(descriptor, form)
        with self.owner.condition:
            host = self._host()
        self_id = form.selfId
        if descriptor["auth"] == "appSecret":
            try:
                result = host.request("channels.probe", {
                    "pluginId": descriptor["pluginId"], "appId": form.appId,
                    "tenantId": form.tenantId, "credential": form.appSecret.get_secret_value(),
                })
            except HostError as exc:
                raise IMError(str(exc)) from None
            if not isinstance(result, dict) or not result.get("actualSelfId"):
                raise IMError(result.get("code", "AUTH_FAILED") if isinstance(result, dict) else "AUTH_FAILED")
            self_id = result["actualSelfId"]
        with self.owner.condition:
            if host is not self._host() or im_accounts.providers().get(descriptor["id"]) != descriptor:
                raise IMError("STALE_CONFIG")
            row = accounts.register(descriptor, form, self_id)
            retired = self._detach(row["accountId"])
            delivery_ledger.retire_im_work(row["provider"], row["accountId"], before=row["policyRevision"])
        self._close(retired)
        return im_accounts.public(row, descriptor)

    def change(self, descriptor, selection, *, enable=None):
        """Compare and swap the policy, then retire the old session before granting the new one."""
        with self.owner.condition:
            current = accounts.read(descriptor, selection)
            if enable is None:
                enable = current["enabled"]
                # Clearing the last recipient is always a valid revocation.
                proposed = selection.model_dump(exclude_unset=True)
                owner = proposed.get("ownerPeerId", current["ownerPeerId"])
                groups = proposed.get("permissions", current["permissions"])["groups"]
                members = proposed.get("groupAllowlist", current["groupAllowlist"])
                if not owner and not (groups and members):
                    enable = False
            if enable:
                self._host()
                if self._unsettled(current):
                    if not isinstance(selection, im.IMConfigure):
                        raise IMError("OUTCOME_UNKNOWN")
                    enable = False
                if enable:
                    try:
                        im_accounts.secret(current)
                    except IMError:
                        if not isinstance(selection, im.IMConfigure):
                            raise
                        # Revocation must work even when the old credential has expired.
                        enable = False
            row = accounts.update(descriptor, selection, enabled=enable)
            retired = self._detach(row["accountId"])
            delivery_ledger.retire_im_work(row["provider"], row["accountId"], before=row["policyRevision"])
        self._close(retired)
        if enable:
            self._open(descriptor, row)
        return im_accounts.public(row, descriptor, self.status(row))

    def _open(self, descriptor, row):
        slot = row["accountId"]
        with self.owner.condition:
            host = self._host()
            if (slot in self._stopping or slot in self._live
                    or im_accounts.providers().get(row["provider"]) != descriptor):
                raise IMError("STALE_CONFIG")
            accounts.read(descriptor, im.IMSelection(accountId=slot, policyRevision=row["policyRevision"]))
            accounts.check_grants(descriptor, row)
            if not row["enabled"] or self._unsettled(row):
                raise IMError("OUTCOME_UNKNOWN")
            binding = im_accounts.bind(row, uuid.uuid4().hex)
            args = {"binding": binding, "policy": im_accounts.policy(row), **im_accounts.secret(row)}
            current = Connection(row, descriptor, binding, host, {"status": "connecting"})
            self._live[slot] = current
            self._failed.pop(slot, None)
            self.owner.qq_inbox.bind(row["pluginId"], slot, binding["channelId"], host.request, source=row["provider"])
        try:
            reply = host.request("channels.connect", args, timeout=25)
        except HostError as exc:
            reply = {"status": "attention_required", "code": IMError(str(exc)).code}
        with self.owner.condition:
            if not self._current(current):
                raise IMError("STALE_CONFIG")
            # A status event may have overtaken the connect response.
            if current.health["status"] == "connecting":
                self.report({**_channel(binding), **_public_state(reply)})

        phone_events.changed("account")

    def restore(self):
        """Reconnect enabled accounts independently. No login, owner grant or replay by inference."""
        with self.owner.condition:
            for slot, current in list(self._live.items()):
                if not self._current(current):
                    self._detach(slot)
        catalog = im_accounts.providers()
        for row in accounts.rows(catalog):
            delivery_ledger.retire_im_work(row["provider"], row["accountId"], before=row["policyRevision"])
            if not row["enabled"] or not row["configured"]:
                continue
            try:
                self._open(catalog[row["provider"]], row)
            except IMError as exc:
                with self.owner.condition:
                    if row["accountId"] not in self._live:
                        self._failed[row["accountId"]] = {"status": "attention_required", "code": exc.code}

    def authorizes(self, event, *, activation=None):
        with self.owner.condition:
            connection = self._live.get(event.accountId)
            return bool(connection and self._current(connection) and connection.current(event)
                        and (activation is None or connection.activation == activation))

    def history_senders(self, event):
        with self.owner.condition:
            if not self.authorizes(event):
                raise ValueError("No authorized IM session")
            if event.conversationKind == "private":
                return [event.senderId]
            groups = self._live[event.accountId].account["groupAllowlist"]
            return next((g["memberIds"] for g in groups if g["peerId"] == event.peerId), [])

    def authorize_reply(self, run_id, params, segment):
        """The model cannot supply an address, a previous bot's channel, or a new text suffix."""
        route = params.get("route")
        allowed = {"pluginId", "accountId", "peerId", "selfId", "policyRevision", "audience",
                   "route", "deliveryId", "text", "contentType"}
        if (set(params) - allowed or params.get("contentType", "text") != "text"
                or not isinstance(segment, dict)
                or set(segment) != {"id", "index", "start", "end", "text", "generation"}):
            raise CoordinationError("UNSUPPORTED")
        if not isinstance(route, dict) or not isinstance(route.get("source"), str):
            raise CoordinationError("Missing IM route")
        event = self.for_run(run_id, route.get("source"))
        keys = ("pluginId", "accountId", "peerId", "selfId", "policyRevision")
        if (not event or self._live[event.accountId].authorized_run != run_id
                or type(segment["index"]) is not int or segment["index"] < 0
                or any(type(segment[key]) is not int for key in ("generation", "start", "end"))
                or not isinstance(segment["text"], str) or not segment["text"].strip()
                or route != event.route() or not im_identity.matches_route(route, event)
                or any(type(params.get(k)) is not type(route[k]) or params[k] != route[k] for k in keys)
                or params.get("audience") != im_identity.audience(event)
                or params.get("deliveryId") != segment.get("id")
                or segment.get("id") != f"out:{run_id}:{segment.get('index')}"
                or params.get("text") != segment.get("text")):
            raise CoordinationError("IM conversation authorization changed")
        return {k: params[k] for k in (*keys, "route", "deliveryId", "text")}

    def reply_scope(self, event, row):
        """Verify the durable route before inference, even after a lost first ACK.

        Never trust a duplicate's mutable sender fields. One idempotent local
        RPC covers normal ingress, lost ACK and resume. Run it on the worker
        so the pipe reader is never waiting for its own response.
        """
        with self.owner.condition:
            connection = self._live.get(event.accountId)
            if not connection or not self.authorizes(event):
                return None
            scope = IMReplyScope(event, self, connection.activation)
            if self.for_run(row["run_id"], event.source) != event or db.query(
                """SELECT 1 FROM runs WHERE id=? UNION ALL SELECT 1 FROM outbox WHERE run_id=? LIMIT 1""",
                (row["run_id"], row["run_id"]),
            ):
                return None
        try:
            restored = connection.host.request("channels.restore", {
                **_channel(connection.binding), "events": [event.model_dump(exclude_none=True)],
            })
        except HostError:
            return None
        with self.owner.condition:
            if (not isinstance(restored, dict) or type(restored.get("restored")) is not int
                    or restored["restored"] != 1 or not scope.authorization()):
                return None
            if self.for_run(row["run_id"], event.source) != event:
                return None
            connection.authorized_run = row["run_id"]
            return scope

    def for_run(self, run_id, source):
        if not isinstance(source, str) or source in im_identity.RESERVED:
            return None
        row = delivery_ledger.incoming_for_run(run_id)
        event = im_identity.stored_event(row)
        if (event and event.source == source and event.contentType == "text"
                and row["status"] in {"queued", "processing"} and self.authorizes(event)):
            return event
        return None

    def record(self, data, current):
        from .channel_ingress import InboxFull
        try:
            event = im.IMIncoming.model_validate({k: v for k, v in data.items() if k != "inboxId"})
        except ValidationError:
            return "ignored"
        with self.owner.condition:
            connection = self._live.get(event.accountId)
            if (not connection or not current() or not self._current(connection)
                    or event.channelId != connection.binding["channelId"]):
                raise InboxFull("IM connection retired")
            if event.binding() != connection.binding:
                return "ignored"
            if not im_identity.permits(connection.account, connection.descriptor["capabilities"], event):
                return "ignored"
            if connection.health["status"] != "connected":
                raise InboxFull("IM connection is unavailable")
            status = self.owner._pending_status(event.source)
            if event.contentType != "text":
                status = "unsupported"
            elif self._unsettled(connection.account):
                status = "held_unknown"
            row = delivery_ledger.record_incoming(
                event.source, event.accountId, event.externalMessageId, event.text, status=status,
                peer_id=event.peerId, sender_id=event.senderId, self_id=event.selfId,
                audience=im_identity.audience(event), policy_revision=event.policyRevision, attachments=[],
                display_text=None, qq_metadata=None, event=event,
            )
            if row is None:
                raise InboxFull("IM inbox full")
            self.owner.condition.notify_all()
            return "committed" if row["acceptedNew"] else "duplicate"

    def result(self, prepared, receipt):
        """The event can arrive before, after or instead of the matching RPC response."""
        command_id = prepared.permit["commandId"]
        if isinstance(receipt, dict) and receipt.get("commandId") == command_id:
            self.owner.record_receipt(receipt)
        delivery_ledger.record_dispatch_error(command_id, "unknown")
        row = delivery_ledger.find_command(command_id)
        if row is None:
            raise CoordinationError("The original IM command is unavailable")
        if row["status"] == "unknown":
            self.settled(json.loads(row["payload"]), "unknown")
        return {"receipt": {"commandId": command_id, "status": row["status"]}}

    def settled(self, payload, status, *, previous=None):
        with self.owner.condition:
            connection = self._live.get(payload["accountId"])
            if not connection or connection.binding["channelId"] != payload["channelId"]:
                return
            # A delivery receipt can settle an outstanding write but can never
            # certify a new socket, undo a pause, or approve a different bot.
            if status != "unknown" and not connection.unresolved and previous != "unknown":
                return
            connection.unresolved = self._unsettled(connection.account)
            if not connection.unresolved and connection.health["status"] == "connected":
                self._release(connection)
            self.owner.condition.notify_all()
        phone_events.changed("account")

    def _release(self, connection):
        """Restore only unstarted, same-policy ingress after a clean process restart."""
        row = connection.account
        with db.tx() as conn:
            conn.execute("""UPDATE inbox SET im_event=json_set(im_event,'$.channelId',?),status=?
                WHERE source=? AND account_id=? AND self_id=? AND policy_revision=?
                AND status IN ('held_restart','held_unknown') AND im_event IS NOT NULL AND json_valid(im_event)
                AND NOT EXISTS (SELECT 1 FROM outbox WHERE outbox.run_id=inbox.run_id)
                AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.id=inbox.run_id)""", (
                    connection.binding["channelId"], self.owner._pending_status(row["provider"]),
                    row["provider"], row["accountId"], row["selfId"], str(row["policyRevision"])))
        self.owner.condition.notify_all()

    @staticmethod
    def _unsettled(row):
        delivery_ledger.ensure_schema()
        return bool(db.query(f"SELECT 1 FROM outbox WHERE status='unknown' AND {_OPERATIONS} LIMIT 1", row))

    def records(self, descriptor, slot):
        with self.owner.condition:
            current = next((a for a in accounts.rows({descriptor["id"]: descriptor})
                            if a["accountId"] == slot), None)
            if not current:
                raise IMError("STALE_CONFIG")
            delivery_ledger.ensure_schema()
            stopped = slot not in self._live and slot not in self._stopping
        records = []
        for row in db.query(f"""
             SELECT command_id, at, status, json_extract(receipt, '$.code') AS code
             FROM outbox WHERE {_OPERATIONS}
             ORDER BY status='unknown' DESC, at DESC, rowid DESC LIMIT 100""", current):
            status = row["status"]
            if status in {"executing", "started"}:
                status = "pending"
            code = row["code"] if isinstance(row["code"], str) and row["code"] in im_accounts.CODES else None
            if status == "unknown":
                code = "OUTCOME_UNKNOWN"
            records.append(im.IMRecord(commandId=row["command_id"], accountId=slot, status=status,
                                       action="reply", at=row["at"], code=code,
                                       executorQuiescent=stopped).model_dump(exclude_none=True))
        return {"records": records}

    def reconcile(self, descriptor, form):
        with self.owner.condition:
            row = accounts.read(descriptor, form)
            if row["accountId"] in self._live or row["accountId"] in self._stopping:
                raise IMError("OUTCOME_UNKNOWN")
            delivery_ledger.ensure_schema()
            with db.tx() as conn:
                command = conn.execute(f"""SELECT run_id FROM outbox
                    WHERE command_id=:command AND status='unknown' AND {_OPERATIONS}""",
                    row | {"command": form.commandId}).fetchone()
                if not command:
                    raise IMError("STALE_CONFIG")
                conn.execute("UPDATE outbox SET status='closed_unknown' WHERE command_id=?", (form.commandId,))
                conn.execute("""UPDATE inbox SET status='closed_unknown' WHERE run_id=? AND im_event IS NOT NULL
                             AND status='unknown'""", (command["run_id"],))
        phone_events.changed("delivery")
        return self.records(descriptor, form.accountId)
