"""Prepare commands under the attention lock, execute outside it, reconcile in the ledger."""

from __future__ import annotations

from dataclasses import dataclass
import json
import threading

from ..core.plugin_host import HostError, PluginHost
from . import checkpoint, delivery_ledger, intro, mods, phone_events
from .run_context import CoordinationError
from .social import social
from .social_actions import ACTIONS, MUTATIONS


class PluginConfiguration:
    """MCP updates and QQ reconnects share one monotonically increasing host revision."""

    def __init__(self):
        self._lock = threading.Lock()
        self._host_revision = 0
        self.mcp_configs = []
        self.mcp_revision = -1

    def configure(self, host, configs, *, tolerate_errors=True, revision=None, guard=None, timeout=35):
        with self._lock:
            if guard and not guard():
                return {"stale": True}
            if revision is not None and revision < self.mcp_revision:
                return {"stale": True}
            if configs is not None:
                self.mcp_configs = list(configs)
            if revision is not None:
                self.mcp_revision = revision
            channels = social.host_configs() if mods.integration_root("momo.qq") else []
            self._host_revision += 1
            params = {
                "plugins": self.mcp_configs + channels,
                "tolerateErrors": tolerate_errors,
                "configurationRevision": self._host_revision,
            }
        # A later revocation must reach the host while an older connection is
        # still opening. The host rejects stale configuration revisions.
        if host and (not guard or guard()):
            return host.request("plugins.configure", params, timeout=timeout)
        return {}


@dataclass(frozen=True)
class CommandScope:
    """A snapshot taken by the session owner while it holds the attention lock."""

    run_id: str
    host: PluginHost | None
    epoch: int
    started: bool
    valid: bool
    focus: bool
    phone_paused: bool
    interrupt_hold: bool
    im_session: object | None = None

    def phone_blocked(self, *, local_owner: bool) -> bool:
        return self.phone_paused or (self.interrupt_hold and not local_owner)


@dataclass(frozen=True)
class Admission:
    """Keep slow preparation and query postprocessing bound to their original turn."""

    scope: CommandScope
    generation: int
    audience: str

    def current(self, scope: CommandScope) -> bool:
        return (
            scope.started
            and scope.valid
            and scope.run_id == self.scope.run_id
            and scope.host is self.scope.host
            and scope.epoch == self.scope.epoch
            and self.generation == checkpoint.generation()
            and self.audience == checkpoint.audience()
        )


# These host errors occur before the executor begins. An authenticated
# receipt observed in flight still takes precedence over a later RPC error.
_NOT_DISPATCHED = {
    "PAUSED",
    "STALE_PERMIT",
    "INVALID_PERMIT",
    "DUPLICATE_COMMAND",
    "CAPACITY",
    "TOOL_UNAVAILABLE",
    "STALE_CONFIG",
    "Plugin host is unavailable",
    "PERMISSION_DENIED",
    "CHANNEL_UNAVAILABLE",
    "IDENTITY_MISMATCH",
}
_CHANNEL_REJECTED = {"PLUGIN_UNAVAILABLE", "CAPABILITY_UNAVAILABLE", "FORBIDDEN", "INPUT"}
_CHANNEL_METHODS = {"channels.send", "channels.action"}
_QUERIES = ACTIONS.keys() - MUTATIONS


@dataclass(frozen=True)
class PreparedCommand:
    host: PluginHost
    method: str
    params: dict
    permit: dict

    def _failure_status(self, error: HostError) -> str:
        if self.method == "channels.action" and self.params["action"] in _QUERIES:
            return "failed"
        if str(error) in _NOT_DISPATCHED:
            return "failed"
        if self.method in _CHANNEL_METHODS and str(error) in _CHANNEL_REJECTED:
            return "failed"
        # A lost acknowledgement must never cause a possible mutation to replay.
        return "unknown"

    def execute(self):
        try:
            return self.host.request(self.method, {**self.params, "permit": self.permit}, timeout=35)
        except HostError as error:
            delivery_ledger.record_dispatch_error(self.permit["commandId"], self._failure_status(error))
            if self.method in _CHANNEL_METHODS:
                phone_events.changed("delivery")
            raise


def _authorize_reply(scope: CommandScope, params: dict, segment: dict | None):
    if scope.phone_blocked(local_owner=False):
        raise CoordinationError("Phone activity is paused")
    if "route" in params or "deliveryId" in params:
        if scope.im_session is None or segment is None or segment.get("generation") != checkpoint.generation():
            raise CoordinationError("IM reply authority changed")
        return scope.im_session.authorize_reply(scope.run_id, params, segment)
    account = social.authorize_send(
        params["accountId"],
        params["peerId"],
        params["policyRevision"],
        audience=params.get("audience"),
    )
    identity = account["expectedSelfId"]
    if segment is not None and (
        segment["generation"] != checkpoint.generation() or params.get("selfId") != identity
    ):
        raise CoordinationError("QQ reply authority changed")
    return {**params, "selfId": identity}


def _authorize_action(scope: CommandScope, params: dict, command_id: str):
    if scope.phone_blocked(local_owner=params["localOwner"]):
        raise CoordinationError("QQ activity is paused")
    social.authorize_action(
        params["action"],
        params["authorizationArguments"],
        account_id=params["accountId"],
        revision=params["policyRevision"],
        audience=params["audience"],
        local_owner=params["localOwner"],
        consume=True,
        command_id=command_id,
    )


def prepare(
    scope: CommandScope, method: str, params: dict, *, expected: Admission | None = None
) -> PreparedCommand:
    """Check policy and reserve the command before releasing the attention lock."""
    if not scope.valid or (expected is not None and not expected.current(scope)):
        raise CoordinationError("Stale execution")
    if intro.restricted():
        raise CoordinationError("Plugin activity is paused during intro")
    if scope.focus:
        raise CoordinationError("Plugin activity is paused while focusing")
    if scope.host is None:
        raise HostError("Plugin host is unavailable")

    if scope.im_session is not None:
        row = delivery_ledger.incoming_for_run(scope.run_id)
        if row and row["im_event"] is not None and (method != "channels.send" or "route" not in params):
            raise CoordinationError("Only an original-route IM reply is available")
        if method == "virtual.deliver" and (not row or row["source"] != "virtual"):
            raise CoordinationError("Missing virtual authority")
    segment = None
    if method == "channels.send":
        params = dict(params)
        segment = params.pop("_segment", None)
        params = _authorize_reply(scope, params, segment)
    permit = scope.host.permit(scope.run_id)
    if method == "channels.action":
        _authorize_action(scope, params, permit["commandId"])
    if not delivery_ledger.register_command(
        scope.run_id,
        permit["commandId"],
        permit["activityEpoch"],
        method,
        params,
        segment=segment,
    ):
        raise CoordinationError("This reply segment was already submitted")
    return PreparedCommand(scope.host, method, params, permit)


def unresolved_commands():
    """Read-only QQ queries cannot create a barrier for a future meeting."""
    commands = []
    for row in delivery_ledger.unknown_commands():
        payload = json.loads(row["payload"])
        method = payload.get("method")
        params = payload.get("params", payload)
        if method == "channels.send" and params.get("deliveryId"):
            # A bot's pending record is reconciled in that account only.
            continue
        if (
            method in {"plugins.callTool", "channels.send"}
            or method == "channels.action"
            and params.get("action") in MUTATIONS
            or json.loads(row["receipt"] or "{}").get("requiresReconciliation")
        ):
            commands.append(row)
    return commands
