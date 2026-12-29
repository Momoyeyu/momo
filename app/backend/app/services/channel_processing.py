"""Execute a claimed channel turn. Scheduling never imports the model or delivery handlers."""

from functools import partial
import json

from . import channel_ingress, channel_reply, dialogue_input, im_identity, qq_forwards, turn
from .coordinator import Coordinator, ChannelAdmission
from .run_context import audience_scope, current_run, CoordinationError


def process_channel(session: Coordinator, row, admission: ChannelAdmission):
    run_id = row["run_id"]
    source = row["source"]
    if source == "virtual":
        if not session.virtual_enabled or row["im_event"] is not None:
            session.inbox_status(row["id"], "held_scope")
            return
        scope = context = None
    elif source == "qq" and row["im_event"] is None:
        scope = channel_ingress.QQReplyScope(row)
        context = scope.prompt_context(
            lambda params: session.host.request("plugins.promptContext", params, timeout=3)
        )
        if context is None:
            session.inbox_status(row["id"], "held_scope")
            return
    else:
        context = im_identity.stored_event(row)
        if not context or context.contentType != "text":
            session.inbox_status(row["id"], "held_scope")
            return
        scope = session.im.reply_scope(context, row)
        if not scope:
            session.inbox_status(row["id"], "held_scope")
            return
    if not session.admit_channel_input(row, admission, scope, begin_processing=True):
        return

    def verify_authority(*, refresh=False):
        if not session.valid_run(run_id) or session.epoch != admission.epoch:
            raise CoordinationError("Conversation was withdrawn")
        if (refresh or source != "qq") and not scope.authorization():
            raise CoordinationError("Conversation authorization changed")

    token = current_run.set(run_id)
    try:
        content = dialogue_input.from_inbox(row, partial(session.social_action, "media.incoming"))
        if source == "qq":
            with audience_scope(row["audience"]):
                content.forwarded = qq_forwards.current_page(row, session.social_action)
        if not session.admit_channel_input(row, admission, scope, begin_processing=False):
            return
        events = list(
            turn.run_turn(
                content,
                run_id=run_id,
                source=row["source"],
                audience=row["audience"],
                retry_of=row["retry_of"] or None,
                external_message_id=(row["external_id"] if row["im_event"] else
                                     json.dumps([row["account_id"], row["peer_id"], row["external_id"]])),
                plugin_context=context,
                expected_generation=admission.generation,
                validate_event=verify_authority if scope else None,
            )
        )
    finally:
        current_run.reset(token)

    reply = "".join(e.get("text", "") for e in events if e["t"] == "sentence")
    failure = next((e for e in events if e["t"] == "error"), None)
    if source == "qq":
        from .qq_delivery import finish_without_text

        if finish_without_text(row["id"], run_id, bool(reply.strip()), failure):
            return
    elif scope and not scope.authorization():
        session.inbox_status(row["id"], "held_scope")
        return
    elif failure and scope:
        from .qq_delivery import failure_code
        session.inbox_status(row["id"], "failed", failure_code=failure_code(failure))
        return
    current = session.valid_run(run_id) and session.epoch == admission.epoch
    if reply.strip() and current:
        if source == "virtual":
            status = channel_reply.deliver_virtual(row, reply, events, command=session.command)
        else:
            status = channel_reply.deliver_messages(
                row,
                events,
                admission.generation,
                command=session.command,
                show_draft=session.set_phone_draft,
                event=None if source == "qq" else context,
            )
        session.inbox_status(row["id"], status)
    elif not session.hold_unstarted_reply(row):
        empty = current and not reply.strip()
        session.inbox_status(
            row["id"],
            "failed" if empty else "interrupted",
            failure_code="empty_response" if empty and scope else None,
        )
