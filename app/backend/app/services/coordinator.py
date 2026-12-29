"""One activated brain, durable ingress, and server-owned presentation attention."""
from __future__ import annotations

from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from collections.abc import Callable
import json
import os
import threading
import time
import uuid

from ..core import db, state
from ..core.instance_lock import InstanceLock
from ..core.plugin_host import PluginHost, HostError
from .turn_queue import WebQueue, open_queue
from . import activity_lifecycle, channel_ingress, delivery_ledger, phone_events
from . import im_identity, plugin_commands, qq_commands
from .im_session import IMSession
from .run_context import CoordinationError, PresentationBusy, current_run
from .plugin_session import runtime as plugin_session
from .presentation_receipts import PresentationReceipts
from .qq_session import GroupAuthority, HostLifetime, QQSession, SessionPorts

LEASE_SECONDS = 15
STOP_SECONDS = 5
RETIRED_CHANNEL_PLUGINS = {"momo-wechat": "wechat"}


@dataclass(frozen=True)
class ChannelAdmission:
    """The attention epoch and generation granted to one channel run."""
    epoch: int
    generation: int


class Coordinator:
    def __init__(self):
        self.condition = threading.Condition(threading.RLock())
        self.transition = threading.Lock()
        # A stream may be resumed by a different ASGI worker thread; Lock,
        # unlike RLock, can be released after that synchronous generator resumes.
        self.reasoning_lock = threading.Lock()
        self.started = False
        self.core_id = uuid.uuid4().hex
        self.epoch = 0
        self.mode = "dormant"
        self.owner = None
        self._interruption = None
        self.active = None
        self._active_lease = self._active_generation = None
        self.activity = None
        self.last_phone_activity = None
        self.phone_draft = None
        self.presentation = None
        self.paused_presentations = {}
        self.presentation_receipts = PresentationReceipts()
        self.focus = False
        self.phone_paused = False
        self.interrupt_hold = False
        self.agenda = WebQueue()
        self.queue = []  # Waiting runs, observable by other attention clients.
        self.host = None
        self.lock = None
        self.closed = threading.Event()
        self.restoring = False
        self.rebinding = False
        self.virtual_enabled = os.environ.get("MOMO_TEST_VIRTUAL") == "1"
        self.worker_thread = None
        self.controls = {}
        self._plugin_configuration = plugin_commands.PluginConfiguration()
        self.qq_inbox = channel_ingress.ChannelInbox(self._record_channel)
        self.im = IMSession(self)
        self.qq = QQSession(SessionPorts(
            condition=self.condition, transition=self.transition, stop_timeout=STOP_SECONDS,
            host_lifetime=self._qq_host_lifetime, group_authority=self._qq_group_authority,
            busy=lambda: self.active is not None,
            unresolved=lambda: self._unresolved_commands(),
            configure=lambda guard, timeout: self.configure_host_plugins(None, guard=guard, timeout=timeout),
            record=self.record_receipt,
            return_to_title=lambda: self._recover_attention_locked(resume_owner=False),
        ))

    def _qq_host_lifetime(self):
        host = self.host
        instance = getattr(host, "host_instance", None)
        closing = getattr(host, "closed", None)
        if (not self.started or self.closed.is_set() or self.restoring
                or closing is not None and closing.is_set() is True
                or not isinstance(instance, str) or not instance):
            return None
        return HostLifetime(self.core_id, host, instance, self.closed)

    def _qq_group_authority(self):
        from . import checkpoint
        if (self.closed.is_set() or self.restoring or not self.owner
                or self.owner["expiresAt"] <= time.monotonic() or self._pending_status("qq") != "queued"):
            return None
        return GroupAuthority(self.epoch, self.owner["leaseId"], checkpoint.generation(), self._qq_host_lifetime())

    def schema(self):
        delivery_ledger.ensure_schema()

    def start(self, process_channel: Callable[[Coordinator, object, ChannelAdmission], None]):
        if self.started:
            raise CoordinationError("Coordinator is already started")
        self.core_id = uuid.uuid4().hex
        self.closed = threading.Event()
        self.mode, self.owner, self.active, self.activity = "dormant", None, None, None
        self._interruption = None
        self._active_lease = self._active_generation = None
        self.presentation, self.queue = None, []
        self.focus = self.phone_paused = self.interrupt_hold = False
        self.lock = InstanceLock(state.DATA_DIR).acquire()
        try:
            self.agenda = open_queue(self.core_id)
            self.schema()
            self._reload_preferences()
            delivery_ledger.recover_after_restart()
            # A late ingress ACK belongs to the pipe that emitted the event.
            def on_host_event(name, data):
                # Detached hosts may still report final receipts. Their other
                # events cannot mutate the replacement session or its epoch.
                if self.host is host or name == "receipt":
                    self.event(name, data, origin_request=host.request)

            host = PluginHost(self.core_id, on_host_event, lambda: self.epoch)
            self.host = host
            host.start()
            from . import mods
            mods.restore(self.host)
            if self._unresolved_commands():
                self.mode = "paused"
            self.started = True
            self.worker_thread = threading.Thread(
                target=self._worker, args=(process_channel,), name="momo-inbox", daemon=True
            )
            self.worker_thread.start()
            self.qq.schedule_recovery()
            self.im.restore()
        except Exception:
            if self.host:
                self.host.close()
            self.lock.close()
            self.lock = None
            raise

    def stop_inbox(self):
        with self.condition:
            self.closed.set()
            self.condition.notify_all()

    def close(self):
        self.stop_inbox()
        with self.condition:
            workers = (*self.qq.withdraw(), self.qq_inbox.withdraw(), self.worker_thread)
            self.im.reset()
            self.mode = "paused"
            self.owner = None
            self.presentation = None
            self.epoch += 1
            self._cancel_generation()
            self.condition.notify_all()
        if self.host:
            self.host.close()
        for worker in workers:
            if worker and worker is not threading.current_thread():
                worker.join(timeout=STOP_SECONDS)
        with self.condition:
            self.condition.wait_for(lambda: self.active is None, timeout=STOP_SECONDS)
        if self.lock:
            self.lock.close()
        self.started = False

    def _reload_preferences(self):
        try:
            policy = json.loads(db.meta_get("attention_policy", "{}"))
        except (ValueError, TypeError):
            policy = {}
        if not isinstance(policy, dict): policy = {}
        self.focus = policy.get("focus") is True
        self.phone_paused = policy.get("phonePaused") is True
        activity_lifecycle.reload_preferences()

    def _persist_attention_policy(self):
        with db.tx() as c:
            c.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('attention_policy',?)", (json.dumps({"focus": self.focus, "phonePaused": self.phone_paused}),))

    @property
    def mcp_configs(self):
        return self._plugin_configuration.mcp_configs

    @property
    def mcp_revision(self):
        return self._plugin_configuration.mcp_revision

    def configure_host_plugins(self, configs, *, tolerate_errors=True, revision=None, guard=None, timeout=35):
        return self._plugin_configuration.configure(
            self.host, configs, tolerate_errors=tolerate_errors, revision=revision, guard=guard, timeout=timeout,
        )

    def refresh_social_plugins(self):
        return self.configure_host_plugins(None)

    def configure_extensions(self, extensions):
        from ..core.mcp import hub
        hub.bind(self)
        return hub.configure(extensions)

    def event(self, name, data, *, origin_request=None):
        # Never await the host on its reader thread (it owns RPC replies).
        if name == "receipt":
            self.record_receipt(data)
        elif name == "channel.status":
            if origin_request is not None and not channel_ingress.same_port(getattr(self.host, "request", None), origin_request):
                return
            if isinstance(data, dict) and data.get("pluginId") not in (None, "momo-qq"):
                self.im.report(data)
            else:
                phone_events.changed("account")
        elif name == "inbox":
            if not isinstance(data, dict) or self.closed.is_set() or self.restoring:
                return
            source = data.get("source")
            request = origin_request or getattr(self.host, "request", None)
            if source == "virtual":
                if self.virtual_enabled and data.keys() <= {
                    "source", "accountId", "messageId", "externalMessageId", "text", "receivedAt"
                }:
                    channel_ingress.record_virtual(data, self.enqueue)
            elif data.get("inboxId") and request:
                self.qq_inbox.submit(data, request)
            elif source == "qq" and data.get("pluginId", "momo-qq") == "momo-qq":
                self._record_qq(data, lambda: True)
        elif name == "host.paused":
            with self.condition:
                if not self.started or self.closed.is_set():
                    return
                reason = data.get("reason")
                timed_out = reason in ("heartbeat_failed", "heartbeat_expired")
                if timed_out and data.get("activityEpoch", self.epoch) != self.epoch:
                    # A local timeout and the host watchdog may describe the
                    # same grant. A delayed notification must never revoke its
                    # replacement or interrupt the transcript twice.
                    return
                if timed_out and self.mode == "paused" and not self.owner:
                    return
                self._interruption = reason if timed_out or reason == "disconnected" else None
                self.mode = "paused"
                self.owner = None
                self.presentation = None
                self.paused_presentations.clear()
                self.presentation_receipts.clear()
                self.epoch += 1
                self._cancel_generation()
                self.condition.notify_all()
                phone_events.changed("reset")

    def _record_channel(self, data, current):
        if data.get("source") == "qq":
            return self._record_qq(data, current)
        return self.im.record(data, current)

    def _record_qq(self, data, current):
        def enqueue(*args, **kwargs):
            with self.condition:
                if not current() or self.closed.is_set() or self.restoring:
                    raise channel_ingress.InboxFull("QQ session retired")
                return self.enqueue(*args, **kwargs)

        self.schema()
        review = channel_ingress.record_qq(data, enqueue)
        if review is not None:
            with self.condition:
                if current() and not self.closed.is_set() and not self.restoring:
                    self.qq.schedule_review(review)

    def _pending_status(self, source):
        if source == "meeting":
            return "queued"
        if self.mode != "meeting":
            return "held_inactive"
        from . import intro
        if self.focus or intro.restricted():
            return "held_focus"
        if self.phone_paused:
            return "held_paused"
        if self.interrupt_hold:
            return "held_interrupt"
        return "queued"

    def enqueue(self, source, account, external_id, text, *, peer_id="", sender_id="", self_id="", audience="owner", policy_revision="", attachments=None, display_text=None, qq_metadata=None, observed=False):
        if source not in {"meeting", "qq", "virtual"}:
            raise CoordinationError("Unsupported message source")
        if len(str(text).encode('utf-8')) > 262144:
            raise CoordinationError("Message exceeds the input limit")
        self.schema()
        with self.condition:
            pending_status = "observed" if observed else self._pending_status(source)
            row = delivery_ledger.record_incoming(
                source, account, external_id, text, status=pending_status, peer_id=peer_id, sender_id=sender_id,
                self_id=self_id, audience=audience, policy_revision=policy_revision, attachments=attachments,
                display_text=display_text, qq_metadata=qq_metadata,
            )
            if row is None:
                raise channel_ingress.InboxFull("Message inbox is full; please retry later")
            self.condition.notify_all()
        return row

    def inbox_status(self, inbox_id, status, *, failure_code=None):
        delivery_ledger.set_inbox_status(inbox_id, status, failure_code)
        with self.condition:
            self.condition.notify_all()

    def _release_held(self):
        self.schema()
        with db.tx() as c:
            changed = delivery_ledger.update_waiting_remote(c, self._pending_status("qq"))
        if changed:
            phone_events.changed("conversation")

    def record_receipt(self, receipt):
        applied = delivery_ledger.apply_receipt(receipt)
        if applied is not None:
            if applied.payload.get("deliveryId"):
                phone_events.changed("delivery")
                self.im.settled(applied.payload, receipt["status"], previous=applied.previous_status)
            else:
                self.qq.accept_receipt(applied, receipt)
        return applied

    def _unresolved_commands(self):
        return plugin_commands.unresolved_commands()

    @staticmethod
    def _retired_channel_command(row):
        try:
            payload = json.loads(row["payload"])
            params = payload.get("params", payload)
            source = RETIRED_CHANNEL_PLUGINS.get(params.get("pluginId"))
            if payload.get("method") == "channels.send" and source:
                return source, params
        except (ValueError, TypeError, AttributeError):
            pass
        return None

    def retired_operations(self):
        """Unresolved retired sends only; no account storage or credentials."""
        self.schema()
        records = []
        for row in delivery_ledger.unknown_commands(newest_first=True):
            retired = self._retired_channel_command(row)
            if retired:
                source, params = retired
                records.append({"commandId": row["command_id"], "source": source,
                    "accountId": params.get("accountId"), "peerId": params.get("peerId"),
                    "status": "unknown", "createdAt": row["at"], "deliveryStatus": "unknown"})
                if len(records) == 100:
                    break
        return {"records": records}

    def end_retired_wait(self, command_id, *, executor_stopped):
        """A local human ends waiting, without inventing a delivery outcome."""
        if executor_stopped is not True:
            raise CoordinationError("Confirm the retired executor was stopped first")
        with self.transition:
            self.schema()
            row = delivery_ledger.find_command(command_id)
            if row is None or not self._retired_channel_command(row):
                raise ValueError("No matching retired unknown operation")
            prior = json.loads(row["receipt"] or "{}")
            if row["status"] == "closed_unknown" and prior.get("retired") is True and prior.get("executorStoppedByUser") is True:
                return self.snapshot()
            if row["status"] != "unknown":
                raise ValueError("No matching retired unknown operation")
            with self.condition:
                if self.active:
                    raise CoordinationError("Settle the active operation before reconciliation")
            # The retired adapter cannot be loaded by this host. The explicit
            # human attestation concerns any old standalone executor; it is
            # not a claim of provider acceptance or machine-verified delivery.
            self.record_receipt({"commandId": command_id, "runId": row["run_id"],
                "activityEpoch": row["epoch"], "status": "closed_unknown",
                "deliveryStatus": "unknown", "reconciled": True,
                "retired": True, "executorStoppedByUser": True})
            with self.condition:
                self.condition.notify_all()
            if self._unresolved_commands():
                return self.snapshot()
            return self._recover_attention_locked(resume_owner=False)

    def reconcile_command(self, command_id, outcome):
        if outcome not in {"completed", "failed", "closed_unknown"}:
            raise CoordinationError("An observed outcome or explicit close-unknown is required")
        with self.transition:
            with self.condition:
                if self.active:
                    raise CoordinationError("Settle the active operation before reconciliation")
            row = next((r for r in self._unresolved_commands() if r["command_id"] == command_id), None)
            if row is None:
                raise CoordinationError("Unknown command does not require reconciliation")
            result = self.host.request("commands.reconcile", {"commandId": command_id, "status": outcome}) if self.host else {}
            receipt = result.get("receipt") or {"commandId": command_id, "runId": row["run_id"], "activityEpoch": row["epoch"], "status": outcome, "reconciled": True}
            self.record_receipt(receipt)
            payload = json.loads(row["payload"])
            if outcome == "closed_unknown" and payload.get("accountId"):
                from .social import social
                provider = str(payload.get("pluginId", "")).removeprefix("momo-")
                if provider in {"qq"}:
                    social.quarantine(provider)
            with self.condition:
                self.condition.notify_all()

    def _cancel_generation(self):
        with db.tx() as c:
            c.execute("UPDATE sessions SET generation=generation+1 WHERE id='live'")
        from . import onboarding
        onboarding.rebind_after_interrupt()

    def _revoke(self, reason):
        with self.host.control if self.host else nullcontext():
            return self._revoke_locked(reason)

    def _revoke_locked(self, reason):
        activity_lifecycle.revoke(reason, native=self is runtime)
        with self.condition:
            self.epoch += 1
            epoch = self.epoch
            self._cancel_generation()
            self._interruption = None
            self.presentation = None
            self.paused_presentations.clear()
            self.presentation_receipts.clear()
            self.condition.notify_all()
        if self.host:
            result = self.host.request("revoke", {"activityEpoch": epoch, "reason": reason}, timeout=STOP_SECONDS + 2)
            if not result.get("stopped"):
                raise CoordinationError("Activity stop could not be confirmed; momo is paused")
        with self.condition:
            if not self.condition.wait_for(lambda: self.active is None, timeout=STOP_SECONDS):
                raise CoordinationError("The previous turn has not stopped; momo is paused")

    def _grant(self):
        if self._unresolved_commands():
            raise CoordinationError("Reconcile unknown external command outcomes before continuing")
        if self.host:
            self.host.request("grant", {"activityEpoch": self.epoch})

    def enter(self, client, lease=None, *, restore=False):
        from . import intro
        if not intro.can_boot():
            raise CoordinationError("Complete model configuration before Boot")
        if not self.transition.acquire(blocking=False):
            raise CoordinationError("An attention transition is in progress; retry shortly")
        try:
            with self.condition:
                if self.restoring:
                    raise CoordinationError("Data maintenance is in progress")
                self._expire()
                matching = bool(self.owner and self.owner["clientId"] == client and self.owner["leaseId"] == lease)
                if restore:
                    if not matching or self.mode != "meeting":
                        raise CoordinationError("Activation expired; use Boot from the title")
                if self.owner and not matching:
                    raise CoordinationError("Another window is using momo; return there or leave it first")
                if self._unresolved_commands():
                    raise CoordinationError("Reconcile unknown external command outcomes before continuing")
                self.rebinding = matching
                self.interrupt_hold = matching
                self.mode = "stopping"
            try:
                self._revoke("meeting")
                self._grant()
                with self.condition, db._lock, state.configuration_lock:
                    if not intro.can_boot():
                        raise CoordinationError("Model configuration changed during Boot")
                    self.mode = "meeting"
                    self._interruption = None
                    self.rebinding = False
                    self.interrupt_hold = False
                    new_lease = uuid.uuid4().hex
                    self.agenda.activate(new_lease, matching)
                    self.owner = {
                        "clientId": client, "leaseId": new_lease,
                        "expiresAt": time.monotonic() + LEASE_SECONDS,
                    }
                    intro.did_boot()
                    self._release_held()
                    self.condition.notify_all()
                    if not restore:
                        self.qq.schedule_restore()
                    return self._lease()
            except (HostError, CoordinationError) as error:
                with self.condition:
                    self.mode, self.owner = "paused", None
                raise CoordinationError("Could not settle the previous activity; momo is paused") from error
        finally:
            self.transition.release()

    def set_phone_draft(self, run_id, index, text, phase):
        with self.condition:
            if self.active != run_id or not self.activity or self.activity["source"] in {"meeting", "virtual"}:
                return
            draft = {"runId": run_id, "segmentId": f"out:{run_id}:{index}", "text": text, "phase": phase}
            if draft != self.phone_draft:
                self.phone_draft = draft
                phone_events.changed("typing")

    def _note_phone_activity(self):
        """Retain a presentation hint for short work between snapshots, per Boot."""
        if self.owner and self.activity and (self.activity["source"] not in {"meeting", "virtual"}
                                             or self.activity.get("toolSource") == "qq"):
            self.last_phone_activity = {'lease':self.owner['leaseId'], 'activity':{**self.activity,'eventId':uuid.uuid4().hex}}
            phone_events.changed("activity")
        else:
            phone_events.changed("attention")

    def phone_activity(self):
        with self.condition:
            record=self.last_phone_activity
            if not record or not self.owner or record['lease']!=self.owner['leaseId']:
                return None
            return dict(record['activity'])

    def snapshot(self):
        with self.condition:
            self._expire()
            activity = self.activity
            presentation = None
            if self.presentation:
                presentation = {key: self.presentation[key] for key in ("runId", "token", "generation", "text")
                                if key in self.presentation}
                activity = activity or {
                    "runId": self.presentation["runId"], "source": "meeting",
                    "accountId": None, "phase": "presenting",
                }
            activation = "active" if self.mode == "meeting" else (
                "fault" if self.mode in {"paused", "stopping"} else "dormant"
            )
            result = {
                "mode": self.mode, "epoch": self.epoch, "busy": bool(activity), "activation": activation,
                "focus": self.focus, "phonePaused": self.phone_paused,
                "activity": activity, "presentation": presentation,
            }
            if self._interruption and not self.owner and self.mode == "paused":
                result["interruption"] = self._interruption
            return result

    def _lease(self):
        return {**self.snapshot(), "leaseId": self.owner["leaseId"], "expiresIn": LEASE_SECONDS,
                "phoneVersion": phone_events.version()}

    def _expire(self):
        if self.owner and self.owner["expiresAt"] < time.monotonic():
            self._interruption = "lease_expired"
            self.owner = None
            self.mode = "paused"
            self.presentation = None
            self.epoch += 1
            self._cancel_generation()
            expired_epoch = self.epoch
            def stop_expired():
                try:
                    with self.transition:
                        with self.condition:
                            if self.owner or self.mode != "paused" or self.epoch != expired_epoch:
                                return
                        self._revoke("activation_lease_expired")
                        with self.condition:
                            if not self._unresolved_commands():
                                self.mode = "dormant"
                except (HostError, CoordinationError):
                    pass
            threading.Thread(target=stop_expired, name="momo-expired-lease", daemon=True).start()

    def heartbeat(self, client, lease):
        with self.condition:
            self._expire()
            if not self.owner or self.owner["clientId"] != client or self.owner["leaseId"] != lease or self.restoring:
                raise CoordinationError("Activation lease expired or belongs to another window")
            # Fault ownership permits viewing/reconciling the original operation,
            # never inference or execution. Only explicit human recovery grants.
            self.owner["expiresAt"] = time.monotonic() + LEASE_SECONDS
            return self._lease()

    def recover_attention(self, *, resume_owner=True):
        """Called only by the authenticated human reconciliation endpoint."""
        with self.transition:
            return self._recover_attention_locked(resume_owner=resume_owner)

    def _recover_attention_locked(self, *, resume_owner):
        self.schema()
        if self._unresolved_commands():
            raise CoordinationError("Other unknown commands still need reconciliation")
        with self.condition:
            self.mode = "stopping"
        try:
            self._revoke("human_recovery")
            with self.condition:
                owner_valid = bool(resume_owner and self.owner and self.owner["expiresAt"] > time.monotonic())
            if owner_valid:
                self._grant()
            with self.condition:
                if owner_valid and self.owner and self.owner["expiresAt"] > time.monotonic():
                    self.mode = "meeting"
                else:
                    self.owner, self.mode = None, "dormant"
                self.presentation = None
                self.interrupt_hold = False
                self._release_held()
                self.condition.notify_all()
                phone_events.changed("attention")
                return self.snapshot()
        except (HostError, CoordinationError) as error:
            with self.condition:
                self.mode = "paused"
                phone_events.changed("attention")
            raise CoordinationError("Executor stop or permission could not be confirmed") from error

    def active_meeting_id(self) -> str | None:
        """Read active ownership without triggering an attention transition."""
        with self.condition:
            if (self.started and self.mode == "meeting" and not self.restoring
                    and self.owner and self.owner["expiresAt"] > time.monotonic()):
                return self.owner["leaseId"]
            return None

    def require_meeting(self, client, lease):
        with self.condition:
            self._expire()
            if self.started and (self.mode != "meeting" or not self.owner or self.owner["clientId"] != client or self.owner["leaseId"] != lease):
                raise CoordinationError("Activation lease expired or belongs to another window")

    def leave(self, client, lease):
        if not self.transition.acquire(blocking=False):
            raise CoordinationError("An attention transition is in progress")
        try:
            with self.condition:
                self._expire()
                if not self.owner or self.owner["clientId"] != client or self.owner["leaseId"] != lease or self.restoring:
                    raise CoordinationError("Activation lease expired or belongs to another window")
                self.mode = "stopping"
            try:
                self._revoke("leave_chat")
                with self.condition:
                    self.owner = None
                    self.mode = "paused" if self._unresolved_commands() else "dormant"
                    self.interrupt_hold = False
                    self.paused_presentations.clear()
                    self._release_held()
                    self.condition.notify_all()
            except (HostError, CoordinationError) as error:
                with self.condition:
                    self.mode, self.owner = "paused", None
                raise CoordinationError("Could not stop the active turn; momo is paused") from error
        finally:
            self.transition.release()

    def _external_running(self):
        self.schema()
        return delivery_ledger.has_started_command()

    def prepare_local(self, client, lease):
        """Reserve the next turn without cancelling work already admitted to QQ."""
        self.require_meeting(client, lease)
        with self.condition:
            if self.activity and (self.activity["source"] not in {"meeting", "virtual"}
                                  or self.activity.get("toolSource") == "qq"):
                # The incoming local request holds a FIFO ticket while QQ settles.
                # interrupt_hold would silently revoke the online turn's remaining sends.
                return
            self.interrupt_hold = True
            unsettled = self._external_running()
            self._release_held()
        if unsettled:
            with self.transition:
                try:
                    self._revoke("local_interruption")
                    self._grant()
                except (HostError, CoordinationError) as error:
                    with self.condition:
                        self.mode = "paused"
                    raise CoordinationError("Phone operation could not settle; check pending operations") from error

    def control(self, client, lease, request_id, action, run_id=None, *, from_run=False):
        self.require_meeting(client, lease)
        retire_desktop = None
        if action not in {"focus_on", "focus_off", "stop", "resume_phone", "use_phone"}:
            raise CoordinationError("Unsupported attention action")
        with self.condition:
            if request_id in self.controls:
                if self.controls[request_id] != action:
                    raise CoordinationError("Control request identity was reused")
                return self.snapshot()
            if from_run and (self.active != run_id or not self.activity or self.activity["source"] != "meeting"):
                raise CoordinationError("Only the current local player input can control attention")
            if run_id and not from_run and self.active and self.active != run_id:
                raise CoordinationError("The activity changed; inspect it before stopping")
            if action == "focus_on": self.focus = True
            elif action == "focus_off": self.focus = False
            elif action == "stop": self.phone_paused = True
            else: self.phone_paused = False
            self._persist_attention_policy()
            if action == "focus_on" and self is runtime:
                retire_desktop = activity_lifecycle.withdraw_desktop_for_focus()
            self.controls[request_id] = action
            if len(self.controls) > 256:
                self.controls.pop(next(iter(self.controls)))
            stop_active = bool(not from_run and action in {"stop", "focus_on"} and ((self.activity and (self.activity["source"] != "meeting" or self.activity.get("toolSource") == "qq")) or self._external_running()))
            self._release_held()
            self.condition.notify_all()
            phone_events.changed("attention")
        if action == "focus_on":
            try:
                try:
                    if retire_desktop:
                        retire_desktop()
                finally:
                    activity_lifecycle.stop_game("user_focus")
            except HostError as error:
                with self.condition:
                    self.mode = "paused"
                raise CoordinationError("Input release could not be confirmed") from error
        if stop_active:
            with self.transition:
                try:
                    self._revoke("user_" + action)
                    self._grant()
                except (HostError, CoordinationError) as error:
                    with self.condition: self.mode = "paused"
                    raise CoordinationError("Stop needs reconciliation; momo is paused") from error
        return self.snapshot()

    def _wait_for_attention(self):
        # Renewals may extend the deadline. The next wake rechecks the owner.
        deadline = self.owner["expiresAt"] if self.owner else None
        self.condition.wait(None if deadline is None else max(0, deadline - time.monotonic()))

    def _admit_turn(self, source, client, lease):
        from . import intro
        if self.restoring:
            raise CoordinationError("Data maintenance is in progress")
        if source == "meeting":
            self.require_meeting(client, lease)
            if intro.phase() in {"memory", "return_title", "celebration"}:
                raise CoordinationError("Return to title to complete intro")
            return
        if self.started and self.mode != "meeting":
            raise CoordinationError("Momo is not activated")
        if self.focus or self.phone_paused or self.interrupt_hold:
            raise CoordinationError("Phone work is held by the current attention policy")
        if intro.restricted():
            raise CoordinationError("Phone work is held during intro")

    @contextmanager
    def run(self, run_id, source="meeting", client=None, lease=None, *, account_id=None,
            cancelled: Callable[[], bool] | None = None):
        from . import checkpoint

        category = source
        if source not in {"meeting", "qq", "virtual"}:
            event = self.im.for_run(run_id, source)
            if not event or event.accountId != account_id:
                raise CoordinationError("Unsupported message source")
            category = "im"
        with self.condition:
            self._admit_turn(source, client, lease)
            agenda = self.agenda
            ticket = agenda.enqueue(run_id, category)
            self.queue.append(run_id)
            try:
                while self.active or self.presentation or agenda.head != ticket:
                    if cancelled is not None and cancelled():
                        raise CoordinationError("Pending conversation cancelled")
                    self._wait_for_attention()
                    if self.closed.is_set() or agenda is not self.agenda:
                        raise CoordinationError("Session ended")
                    self._admit_turn(source, client, lease)
                if cancelled is not None and cancelled():
                    raise CoordinationError("Pending conversation cancelled")
                admission = (self.epoch, checkpoint.generation())
            except BaseException:
                self._release_ticket(agenda, run_id, ticket)
                raise
            finally:
                self.queue.remove(run_id)
            self.active = run_id
            self._active_lease = lease if source == "meeting" else None
            self._active_generation = admission[1]
            self.activity = {"runId": run_id, "source": source, "accountId": account_id, "phase": "thinking"}
            self._note_phone_activity()
        try:
            yield admission
        finally:
            with self.condition:
                try:
                    if self.active == run_id and self.agenda is agenda:
                        self.active = self._active_lease = self._active_generation = None
                        self.activity = self.phone_draft = None
                        phone_events.changed("activity" if category in {"im", "qq"} else "attention")
                        if source == "meeting" and not self.presentation:
                            self.interrupt_hold = False
                            self._release_held()
                finally:
                    self._release_ticket(agenda, run_id, ticket)

    def _release_ticket(self, agenda, run_id, ticket):
        try:
            agenda.release(run_id, ticket)
        except CoordinationError:
            if agenda is self.agenda:
                self.mode = "paused"
            raise
        finally:
            self.condition.notify_all()

    def opening_clock(self, run_id: str | None, *, consume=False) -> str | None:
        """Peek for budget checks, then consume when the first local request is ready."""
        with self.condition:
            if not self.owns_local_run(run_id):
                return None
            return self.agenda.opening_clock(self._active_lease, consume)

    def owns_local_run(self, run_id: str | None, *, generation: int | None = None) -> bool:
        """Check the admitted local lease without causing an attention transition."""
        with self.condition:
            return bool(run_id and self.active == run_id and self.mode == "meeting"
                        and not self.restoring and self.owner
                        and self._active_lease == self.owner["leaseId"]
                        and (generation is None or self._active_generation == generation)
                        and self.owner["expiresAt"] > time.monotonic())

    def can_interrupt_local_reply(self, run_id: str | None) -> bool:
        """A local reply can still own an input while its last words are on screen.

        This check only permits stopping. It must never admit a tool call or
        grant access to history once the inference ticket has been released.
        """
        with self.condition:
            if self.active:
                return self.owns_local_run(run_id)
            lease = self.active_meeting_id()
            if not run_id or not lease:
                return False
            items = (self.presentation,) if self.presentation else self.paused_presentations.values()
            return any(item.get("runId") == run_id and item.get("kind") != "replay"
                       and item.get("leaseId") == lease and item.get("clientId") == self.owner["clientId"]
                       for item in items)

    def present(self, run_id, generation, *, display_run_id=None):
        if not self.started: return None
        with self.condition:
            if self.active != run_id or not self.owner:
                raise CoordinationError("Cannot present a stale run")
            presented_run = display_run_id or run_id
            # A hidden player may stop presentation while the same inference is
            # still streaming. Later sentences must keep that paused capability:
            # issuing a second token would strand the old one and block resume.
            for item in self.paused_presentations.values():
                if all(item.get(key) == value for key, value in {
                    "runId": presented_run, "generation": generation,
                    "clientId": self.owner["clientId"], "leaseId": self.owner["leaseId"],
                }.items()):
                    return item["token"]
            if not self.presentation:
                self.presentation = {"runId": presented_run, "token": uuid.uuid4().hex, "generation": generation, "clientId": self.owner["clientId"], "leaseId": self.owner["leaseId"], "expiresAt": time.monotonic() + 120}
                phone_events.changed("attention")
            return self.presentation["token"]

    def presentation_item(self, token, outcome):
        if outcome in {"resume", "discarded"}:
            paused = self.paused_presentations.get(token)
            if paused is not None or outcome == "resume": return paused
        if outcome == "discarded":
            return self.presentation if self.presentation and self.presentation.get("token") == token else None
        return self.presentation

    def abandon_local_stream(self, inbox_id, run_id, *, failed=False):
        """Release only the cancelled request, including a write failure before its first frame."""
        with self.condition:
            delivery_ledger.set_inbox_status(inbox_id, "failed" if failed else "interrupted", None)
            self.retire_interrupted_reply(run_id)

    def retire_interrupted_reply(self, run_id):
        """Release the matching display and refresh held phone rows under the same lock."""
        item = self.presentation
        if item and item.get("kind") != "replay" and (run_id is None or item["runId"] == run_id):
            self.presentation = None
            phone_events.changed("attention")
        for token, paused in list(self.paused_presentations.items()):
            if run_id is None or paused["runId"] == run_id:
                self.paused_presentations.pop(token)
        if (self.interrupt_hold and not self.presentation and self.active in (None, run_id)
                and not delivery_ledger.other_local_pending(run_id)):
            self.interrupt_hold = False
            self._release_held()
        self.condition.notify_all()

    def complete_presentation(self, client, lease, run_id, token, generation, outcome="completed"):
        self.require_meeting(client, lease)
        with self.condition:
            item = self.presentation_item(token, outcome)
            if outcome == "discarded" and item is None: return self.snapshot()
            if not item or any(item.get(k) != value for k, value in {"runId": run_id, "token": token, "generation": generation, "clientId": client, "leaseId": lease}.items()):
                raise CoordinationError("Presentation capability is stale or belongs to another run")
            if outcome == "discarded":
                # Retire only this capability. A later visible reply may already
                # own presentation; an old hidden turn must not release it.
                self.paused_presentations.pop(token, None)
                if self.presentation is item: self.presentation = None
                if not self.presentation:
                    self.interrupt_hold = False
                    self._release_held()
            elif outcome == "resume":
                if self.active or self.presentation:
                    raise PresentationBusy("Another activity owns attention; retry after it settles")
                from .checkpoint import generation as current_generation
                if current_generation() != generation:
                    self.paused_presentations.pop(token, None)
                    raise CoordinationError("Presentation belongs to an interrupted generation")
                self.presentation = self.paused_presentations.pop(token)
                self.interrupt_hold = True
            else:
                self.presentation = None
                if outcome == "stopped" and item.get("kind") != "replay": self.paused_presentations[token] = item
                self.interrupt_hold = False
                self._release_held()
            self.condition.notify_all()
            phone_events.changed("attention")
            return self.snapshot()

    def replay(self, client, lease, run_id, event_id):
        from . import checkpoint
        with self.condition:
            self.require_meeting(client, lease)
            text = checkpoint.replay_text(run_id, event_id)
            if not text:
                raise CoordinationError("Only a visible local assistant reply may be replayed")
            if self.active or self.presentation:
                raise CoordinationError("Another activity owns attention")
            self.presentation = {"runId": run_id, "token": uuid.uuid4().hex, "generation": checkpoint.generation(), "clientId": client, "leaseId": lease, "kind": "replay", "text": text, "expiresAt": time.monotonic() + 120}
            self.interrupt_hold = True
            self.condition.notify_all()
            phone_events.changed("attention")
            return self.snapshot()

    def hold_unstarted_reply(self, item, *, require_prefetch=False):
        # A forward lookup may precede inference. No write, even an uncertain
        # one, may be replayed when the player releases the attention hold.
        with self.condition:
            held = (self.mode == "meeting" or self.rebinding and self.mode == "stopping") and (self.interrupt_hold or self.focus or self.phone_paused)
            if not held:
                return False
            if item["source"] != "qq":
                # An IM turn may wait before inference, never after a model request.
                if not self.im.for_run(item["run_id"], item["source"]):
                    return False
                if db.query("SELECT 1 FROM runs WHERE id=?", (item["run_id"],)):
                    return False
            with db.tx() as c:
                if not delivery_ledger.can_requeue_qq(c, item["run_id"], require_prefetch=require_prefetch):
                    return False
                delivery_ledger.requeue_unsubmitted(c, item, self._pending_status(item["source"]))
            phone_events.changed("conversation")
            return True

    def valid_run(self, run_id):
        from .checkpoint import pi_revoked
        with self.condition:
            self._expire()
            return not pi_revoked(run_id) and (not self.started or (not self.restoring and self.active == run_id and self.mode == "meeting"))

    def command_scope(self, run_id: str) -> plugin_commands.CommandScope:
        """Snapshot after checking expiry, which may withdraw the current lease."""
        valid = self.valid_run(run_id)
        return plugin_commands.CommandScope(
            run_id=run_id, valid=valid, host=self.host, epoch=self.epoch, started=self.started,
            focus=self.focus, phone_paused=self.phone_paused, interrupt_hold=self.interrupt_hold,
            im_session=self.im,
        )

    def social_action(self, action, arguments):
        return qq_commands.execute(self, action, arguments)

    def command(self, method, params, run_id=None, *, expected=None):
        run_id = run_id or current_run.get()
        with self.condition:
            prepared = plugin_commands.prepare(self.command_scope(run_id), method, params, expected=expected)
            if self.activity:
                self.activity["phase"] = "sending" if method == "channels.send" else "tool"
                if method == "channels.action":
                    self.activity["toolSource"] = "qq"
                if method in {"channels.send", "channels.action"}:
                    self.activity["peerId"] = ("chat_" + params["audience"][3:] if params.get("route")
                                               else params.get("peerId"))
                    self._note_phone_activity()
        im_reply = "deliveryId" in prepared.params and method == "channels.send"
        try:
            result = prepared.execute()
            receipt = result.get("receipt", result) if isinstance(result, dict) else {}
            if im_reply:
                return self.im.result(prepared, receipt)
            if receipt.get("commandId"):
                self.record_receipt(receipt)
            if receipt.get("status") == "unknown" and self.started:
                with self.condition:
                    self.mode = "paused"
                    self.condition.notify_all()
            return result
        except HostError:
            if im_reply:
                return self.im.result(prepared, None)
            if self.started and self._unresolved_commands():
                with self.condition:
                    self.mode = "paused"
                    self.epoch += 1
                    self._cancel_generation()
                    self.condition.notify_all()
                self.qq.schedule_recovery()
            raise
        finally:
            with self.condition:
                if method == "channels.action" and self.activity and self.activity.get("runId") == run_id:
                    self.activity.pop("toolSource", None)
                    self.activity["phase"] = "thinking"
                    phone_events.changed("activity")

    @contextmanager
    def maintenance(self):
        with self.transition:
            with self.condition:
                self.restoring = True
                self.qq.withdraw()
                self.qq_inbox.withdraw()
                self.mode = "stopping"
            suspended = False
            try:
                self._revoke("data_maintenance")
                self.im.close_for_restore()
                suspended = True
                yield
            finally:
                self.schema()
                self._reload_preferences()
                delivery_ledger.retire_after_restore()
                with self.condition:
                    self.restoring, self.mode, self.owner = False, "paused", None
                    self.presentation = None
                    self.paused_presentations.clear()
                    self.condition.notify_all()
                    phone_events.changed("reset")
                if suspended and self.started and not self.closed.is_set():
                    # The host is paused. Only the next explicit Boot can open
                    # the new routes. Imported work was retired above.
                    self.im.restore()

    def _next_channel_turn(self):
        """Read durable ingress only on changes. Producers notify under the same lock."""
        from . import intro

        with self.condition:
            while not self.closed.is_set():
                self._expire()
                available = (
                    self.mode == "meeting" and not self.restoring
                    and not self.active and not self.presentation and not self.queue
                    and not self.focus and not self.phone_paused and not self.interrupt_hold
                )
                if available and not intro.restricted():
                    first = delivery_ledger.next_queued()
                    if first and first["source"] != "meeting":
                        return first
                self._wait_for_attention()
        return None

    def _worker(self, process_channel):
        while (first := self._next_channel_turn()) is not None:
            # Historical and restored inbox rows keep their text, but only
            # reviewed current transports can acquire inference or delivery.
            if (first["source"] != "qq" and not (first["source"] == "virtual" and self.virtual_enabled)
                    and not self.im.for_run(first["run_id"], first["source"])):
                self.inbox_status(first["id"], "held_scope")
                continue
            try:
                with self.run(first["run_id"], first["source"], account_id=first["account_id"]) as admission:
                    process_channel(self, first, ChannelAdmission(*admission))
            except Exception:
                if not self.hold_unstarted_reply(first):
                    self.inbox_status(first["id"], "interrupted")

    def admit_channel_input(self, row, admission, scope, *, begin_processing):
        """Recheck the original lease after host/media I/O under the scheduling lock."""
        from . import checkpoint
        with self.condition:
            if (not self.valid_run(row["run_id"]) or self.mode != "meeting" or self.focus
                    or self.phone_paused or self.interrupt_hold or self.epoch != admission.epoch
                    or checkpoint.generation() != admission.generation):
                if not self.hold_unstarted_reply(row, require_prefetch=not begin_processing):
                    self.inbox_status(row["id"], "interrupted")
                return False
            if scope and not scope.authorization():
                self.inbox_status(row["id"], "held_scope")
                return False
            if begin_processing:
                self.inbox_status(row["id"], "processing")
            return True



runtime = Coordinator()
plugin_session.bind(lambda: runtime)


def _register_channel_retirement():
    from . import mods

    mods.bind_im_stop(lambda mod_id: runtime.im.forget_mod(mod_id))


_register_channel_retirement()
