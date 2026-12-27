"""Translate admitted QQ tool calls into scoped native requests and bounded results."""

from __future__ import annotations

from dataclasses import dataclass
import sqlite3
from threading import Condition
from typing import Protocol

from . import checkpoint, delivery_ledger, intro, qq_forwards, social_media
from .plugin_commands import Admission, CommandScope
from .run_context import CoordinationError, current_run
from .social import SocialError, social
from .social_actions import MUTATIONS


class Session(Protocol):
    condition: Condition

    def command_scope(self, run_id: str) -> CommandScope: ...
    def command(self, method: str, params: dict, run_id: str, *, expected: Admission) -> dict: ...


@dataclass(frozen=True)
class Conversation:
    admission: Admission
    incoming: sqlite3.Row
    local_owner: bool

    def authorize(self, action: str, arguments: dict) -> dict:
        context = {}
        if not self.local_owner:
            if self.incoming["source"] != "qq":
                raise CoordinationError("QQ tools require a QQ conversation or the local player")
            revision = self.incoming["policy_revision"]
            if not (revision.isascii() and revision.isdigit()):
                raise SocialError("QQ conversation authorization is unavailable")
            context = {"account_id": self.incoming["account_id"], "revision": int(revision)}
            if action in {"stickers.list", "stickers.preview"} and "peerId" not in arguments:
                # Bind an account-wide picker to the admitted peer at every gate.
                arguments = {**arguments, "peerId": self.incoming["peer_id"]}
        grant = social.authorize_action(
            action,
            arguments,
            audience=self.admission.audience,
            local_owner=self.local_owner,
            **context,
        )
        if not self.local_owner and (
            grant["peerId"] != self.incoming["peer_id"]
            or grant["expectedSelfId"] != self.incoming["self_id"]
        ):
            raise CoordinationError("QQ operation cannot access another conversation")
        return grant

    def check_query(self, session: Session, message: str) -> None:
        scope = session.command_scope(self.admission.scope.run_id)
        if (
            not self.admission.current(scope)
            or scope.focus
            or scope.phone_blocked(local_owner=self.local_owner)
            or intro.restricted()
        ):
            raise CoordinationError(message)


def _admit(scope: CommandScope) -> Conversation:
    if not scope.run_id or not scope.started or not scope.valid:
        raise CoordinationError("QQ tools require the current activated run")
    if scope.focus or scope.phone_paused or intro.restricted():
        raise CoordinationError("QQ activity is paused")
    incoming = delivery_ledger.incoming_for_run(scope.run_id)
    audience = checkpoint.audience()
    if incoming is None or incoming["audience"] != audience:
        raise CoordinationError("QQ action audience is not the admitted conversation")
    local = incoming["source"] == "meeting" and audience == "owner"
    if scope.interrupt_hold and not local:
        raise CoordinationError("QQ activity is held for local conversation")
    return Conversation(Admission(scope, checkpoint.generation(), audience), incoming, local)


def _native_arguments(action: str, grant: dict, audience: str) -> dict:
    """Resolve opaque handles only after authorization and outside the attention lock."""
    args = dict(grant["params"])
    if action == "media.send":
        media_id = args.pop("mediaId")
        args.update(social_media.payload(media_id, audience=audience, expected=grant))
    elif action == "message.send":
        from .mods import integration_version
        version = integration_version("momo.qq") or ()
        resolved, size = [], 0
        for part in args["parts"]:
            kind = part["type"]
            if kind in {"attachment", "voice", "video"}:
                media = social_media.payload(part["mediaId"], audience=audience, expected=grant)
                if len(args["parts"]) > 1:
                    if version < (1, 1, 13) or not media["mime"].startswith("image/"):
                        raise SocialError("Only images can be combined with QQ message parts")
                    size += len(media["dataBase64"]) // 4 * 3 - media["dataBase64"].count("=")
                    if size > social_media.MAX_BYTES:
                        raise SocialError("QQ images exceed the message limit")
                if kind == "video":
                    from .qq_video import pack_video
                    part = pack_video(media, native_cover=version >= (1, 1, 9))
                elif kind == "voice":
                    from .qq_audio import voice_part
                    part = voice_part(media)
                else:
                    part = {"type": "attachment", **media}
            resolved.append(part)
        args["parts"] = resolved
    return args


def _project(session: Session, turn: Conversation, action: str, grant: dict, result: dict) -> dict:
    with session.condition:
        # A completed mutation remains a fact even if the player switches
        # conversations. Private query data cannot cross that boundary.
        if action not in MUTATIONS:
            turn.check_query(session, "QQ query result belongs to withdrawn attention")
        filtered = social.filter_action_result(grant, result.get("result", {}))
        if action == "history.list" and "forwardElementId" in grant["params"]:
            try:
                qq_forwards.record_preview(grant, filtered["messages"][0])
            except sqlite3.Error:
                # An optional local preview cannot invalidate a confirmed native read.
                pass
    if action == "media.fetch":
        filtered = social_media.store_result(filtered, audience=turn.admission.audience, expected=grant)
    elif action == "stickers.preview":
        from . import vision

        filtered = vision.prepare_sticker_preview(filtered, grant)
    if action in {"media.fetch", "stickers.preview"}:
        with session.condition:
            turn.check_query(session, "QQ attachment read belongs to withdrawn attention")
            social.authorize_action(
                action,
                grant["params"],
                audience=turn.admission.audience,
                account_id=grant["accountId"],
                revision=grant["policyRevision"],
                local_owner=turn.local_owner,
            )
    receipt = result.get("receipt", {})
    fields = ("commandId", "status", "deliveryStatus", "externalMessageId")
    return {"result": filtered, "receipt": {key: receipt[key] for key in fields if key in receipt}}


def execute(session: Session, action: str, arguments: dict) -> dict:
    run_id = current_run.get()
    with session.condition:
        turn = _admit(session.command_scope(run_id))
        if action == "media.library":
            account = social._account("qq")
            if not (
                turn.local_owner
                and account.get("enabled")
                and account.get("permissions", {}).get("media") is True
            ):
                raise CoordinationError("QQ media library is not granted")
            return {"items": social_media.listing()}
        grant = turn.authorize(action, arguments)

    params = {
        "pluginId": grant["pluginId"],
        "accountId": grant["accountId"],
        "policyRevision": grant["policyRevision"],
        "peerId": grant.get("peerId"),
        "selfId": grant["expectedSelfId"],
        "action": action,
        "arguments": _native_arguments(action, grant, turn.admission.audience),
        "authorizationArguments": grant["params"],
        "audience": turn.admission.audience,
        "localOwner": turn.local_owner,
        "replyMode": not turn.local_owner,
    }
    result = session.command("channels.action", params, run_id, expected=turn.admission)
    return _project(session, turn, action, grant, result)
