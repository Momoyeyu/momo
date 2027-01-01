"""Own a conversation turn and broker Pi requests under its domain authority."""

from __future__ import annotations

from contextlib import nullcontext
from typing import Iterator

from ..core import db, mcp
from ..core.reply_boundaries import continuation_text
from ..core.state import load as load_state
from ..models import ChatMessage, ErrorEvent, State, TurnEvent
from ..contracts.portraits import on_stage
from . import checkpoint, intro, llm, memory, onboarding, pi_transport, prompt_projection, stage_activity, vision
from . import observation as observations
from .capability import TOOLS, builtin_names, run_call
from .reply_presentation import ReplyPresenter
from .run_context import CoordinationError, current_run
from .request_budget import CONTEXT_CAPACITY_ERRORS, RequestBudget

MAX_ROUNDS = 5
INSPECTION_ROUNDS = 12
INTERACTION_ROUNDS = 24


def _event_revoked(validate_event, *, refresh=False):
    if validate_event is None:
        return False
    try:
        validate_event(refresh=refresh)
    except (ValueError, CoordinationError):
        return True
    return False


def run_turn(
    text, presentation=None, first_meeting=False, *, run_id=None, source="meeting", external_message_id=None,
    audience="owner", retry_of=None, plugin_context=None, expected_generation=None, image_ids=None,
    image_note=None, observation=None, validate_event=None, stage_proof=None,
) -> Iterator[TurnEvent]:
    # ASGI may resume successive next() calls under different Context objects.
    # Bind privacy for each step, not across a suspended generator yield.
    from .dialogue_input import DialogueInput
    speech = []
    forwarded = None
    if isinstance(text, DialogueInput):
        forwarded = text.forwarded
        speech = text.speech
        image_ids = text.images
        image_note = '\n'.join(text.notes)
        text = text.text
    iterator = _run_turn(
        text, presentation, first_meeting, run_id=run_id, source=source, external_message_id=external_message_id,
        retry_of=retry_of, plugin_context=plugin_context, expected_generation=expected_generation, image_ids=image_ids,
        image_note=image_note, speech=speech, forwarded=forwarded, observation=observation, validate_event=validate_event, stage_proof=stage_proof,
    )
    sticker_previews = {}
    frame_owner = current_run.get() if source == "meeting" and audience == "owner" else None
    try:
        while True:
            with checkpoint.audience_scope(audience, exclude_run=retry_of), memory.audience_scope(audience), vision.sticker_preview_scope(sticker_previews):
                try:
                    event = next(iterator)
                except StopIteration:
                    return
            yield event
    finally:
        # A cancelled handshake or a failed budget check can leave a frame
        # unconsumed. Drop this turn's pixels even on early return or close.
        if frame_owner and (run_id is None or run_id == frame_owner):
            observations.discard(frame_owner)
        with checkpoint.audience_scope(audience, exclude_run=retry_of), memory.audience_scope(audience):
            iterator.close()



def _run_turn(
    text: str,
    presentation: dict | None = None,
    first_meeting: bool = False,
    *,
    run_id: str | None = None,
    source: str = "meeting",
    external_message_id: str | None = None,
    retry_of: str | None = None,
    plugin_context: dict | None = None,
    expected_generation: int | None = None,
    image_ids=None,
    image_note=None,
    speech=None,
    forwarded=None,
    observation=None,
    validate_event=None,
    stage_proof=None,
) -> Iterator[TurnEvent]:
    """一回合：yield 增量/错误事件（结束即返回）。流程见 services/turn.py。"""
    gen = checkpoint.generation() if expected_generation is None else expected_generation
    if checkpoint.generation() != gen or _event_revoked(validate_event,refresh=True):
        return
    expects_name = source == "meeting" and onboarding.expects_name(allow_new=first_meeting)
    state = load_state()
    # Capture before building the prompt: a load/new session during assembly
    # must invalidate the whole turn, not authorize its old context in a new scene.
    at = db.now_iso()
    if source != "meeting":
        presentation = None
    image_ids = image_ids or []
    model_text = "\n".join([text, *(speech or [])])
    remote = source not in {"qq", "meeting", "virtual"}
    if remote:
        from . import im_identity
        from ..contracts.im import IMIncoming
        if (not isinstance(plugin_context, IMIncoming) or plugin_context.source != source
                or im_identity.audience(plugin_context) != checkpoint.audience()
                or not validate_event or not run_id or plugin_context.text != text
                or image_ids or forwarded or observation or speech):
            raise ValueError("Unsupported current interaction channel")
        model_text = im_identity.external_text(plugin_context, text)
    if source == "qq":
        from .qq_context import model_input
        model_text = model_input(run_id, model_text, forwarded=forwarded)
    try:
        if image_ids:
            vision.require_enabled(state["settings"]["llm"])
            vision.validate_ids(image_ids, audience=checkpoint.audience())
        messages = prompt_projection.build_messages(state, model_text, presentation, source=source, plugin_context=plugin_context, image_ids=image_ids, image_note=image_note, observation=observation)
    except vision.VisionError as error:
        if source != 'qq':
            yield _error(str(error))
            return
        image_ids = []
        messages = prompt_projection.build_messages(state, model_text, source=source,
                                  plugin_context=plugin_context, presentation=None,
                                  image_note='Image content is unavailable. Do not guess its contents.')
    if not checkpoint.begin_turn(
        text,
        gen,
        at,
        run_id=run_id,
        source=source,
        external_message_id=external_message_id,
        retry_of=retry_of,
        observation=observation,
    ):
        return  # 会话已被读档/重置 → 本回合静默作废

    active_run_id = checkpoint.current_run(gen, at)
    errored = False
    spoken = False
    try:
        if image_ids:
            vision.bind(active_run_id, image_ids, checkpoint.audience())
        if expects_name and observation is None:
            from .coordinator import runtime
            direction = onboarding.resolve(text, gen, at, allow_new=first_meeting, reasoning_lock=runtime.reasoning_lock)
            if direction:
                messages.insert(-1, {"role": "system", "content": direction})
        game_event = observation is not None and observation.get("kind") == "minecraft"
        restricted = intro.restricted()
        local_chat = source == "meeting" and checkpoint.audience() == "owner" and not restricted
        extensions = state["settings"]["extensions"] if local_chat else []
        tool_scope = (nullcontext(mcp.ExtTools()) if game_event or remote
                      else mcp.open_tools(extensions, [] if restricted else builtin_names()))
        with tool_scope as ext_tools:
            for event in react(
                messages, ext_tools, state, gen, at, presentation, source=source,
                observation_only=observation is not None and not game_event, game_event=game_event,
                initial_frame=bool(observation and not game_event and observation.get("pixelsFollow") is True),
                validate_event=validate_event, player_text=model_text.strip() if local_chat else "", player_images=bool(image_ids),
                naming=expects_name and observation is None and onboarding.pending_name(at),
                reading_forward=forwarded is not None,
                stage_proof=stage_proof if local_chat and on_stage(presentation) else None,
            ):
                if event['t'] == 'sentence' and event.get('text'):
                    spoken = True
                if event["t"] == "error":
                    errored = True
                    # Roll back before publishing the error so a retry's prompt
                    # cannot pick up an unanswered, failed input.
                    checkpoint.discard_unanswered_turn(gen, at)
                yield event
    except pi_transport.HarnessDisconnected as error:
        errored = True
        checkpoint.discard_unanswered_turn(gen, at)
        if checkpoint.generation() == gen:
            yield _error(str(error))
    except (llm.LlmError, vision.VisionError) as e:
        if checkpoint.generation() != gen or checkpoint.pi_revoked(active_run_id) or _event_revoked(validate_event,refresh=True):
            return
        errored = True
        checkpoint.discard_unanswered_turn(gen, at)
        yield _error(str(e))
    finally:
        if expects_name and observation is None:
            onboarding.settle_reply(at)
        # Also handles setup exceptions, empty/control-only responses and close.
        checkpoint.discard_unanswered_turn(gen, at)
        status = (
            "interrupted"
            if checkpoint.generation() != gen
            else "failed"
            if errored
            else "completed"
        )
        if source == 'qq' and not spoken and status != 'interrupted':
            from .qq_delivery import delivery_outcome
            delivered = delivery_outcome(active_run_id)
            if delivered:
                status = 'shown' if delivered == 'confirmed' else 'unknown'
        checkpoint.finish_turn(gen, at, status)


def react(
    messages: list[ChatMessage],
    ext_tools: mcp.ExtTools,
    state: State,
    gen: int,
    at: str,
    presentation: dict | None = None,
    *, source="meeting", observation_only=False, game_event=False, validate_event=None, initial_frame=False,
    player_text="", player_images=False, naming=False, reading_forward=False, stage_proof: stage_activity.Proof | None = None,
) -> Iterator[TurnEvent]:
    """Present Pi's event stream and serve scoped model-input and domain callbacks."""
    import copy
    import json
    import logging
    import uuid
    from ..core import state as state_store
    from . import capability, computer_tools, minecraft_targets, preferences_tools, qq_forwards, qq_output, state as settings
    from .context_policy import fingerprint
    from .coordinator import runtime
    from .minecraft import minecraft
    from .native_control import native_control
    from .window_input import REVIEW_ONLY_NOTICE, TurnGuard, bare_continuation, inspection_only
    from .dialogue_history import HandoffProjection
    from .prefix_budget import foreground_scope

    cfg = state["settings"]["llm"]
    audience = checkpoint.audience()
    rid = checkpoint.current_run(gen, at)
    remote = source not in {"meeting", "virtual", "qq"}
    instant_message = remote or source == "qq"
    direct_owner = source == "meeting" and audience == "owner" and not (observation_only or game_event)
    local_preferences = direct_owner and bool(player_text)

    # The first greeting has already staged its own name record. Keep a
    # second writer from duplicating or mutating it before the display ACK.
    memory_writes = {"memory_add", "memory_update", "memory_delete"}

    # A release must not broaden the rest of this turn to the desktop. A new
    # binding belongs to the next player request, even if tool names overlap.
    game_generation = native_control.game_generation()
    # Expiring the short-lived evidence must not turn "continue" into a
    # fresh instruction to write. Never look up an old grant to decide this.
    review_only = direct_owner and game_generation is None and (
        native_control.requires_review() or bare_continuation(player_text) or inspection_only(player_text)
    )
    desktop = TurnGuard(rid if direct_owner else None, review_only=review_only)
    handoff = HandoffProjection()

    def window_scope_changed():
        return game_generation != native_control.game_generation()

    def declarations():
        base_tools = [t for t in TOOLS if t['function']['name'] not in memory_writes] if naming or reading_forward else TOOLS
        rows=capability.declarations(ext_tools, source="im" if remote else source, base=base_tools, restricted=intro.restricted(),
                                     game_event=game_event, observation_only=observation_only,
                                     local_settings=local_preferences and runtime.owns_local_run(rid))
        if window_scope_changed() or (game_generation is not None and not (direct_owner and player_text)):
            return [row for row in rows if row["function"]["name"] not in computer_tools.NAMES]
        return [row for row in rows if desktop.allows(row["function"]["name"])]

    tools = declarations()
    targets = (minecraft.entity_targets(player_text if direct_owner else "")
               if any(t["function"]["name"] == "minecraft_action" for t in tools) else None)
    scope = {"runId": rid or uuid.uuid4().hex, "generation": gen, "audience": audience,
             "configId": fingerprint({"llm": cfg, "tools": tools})}
    if instant_message and rid and db.query("SELECT 1 FROM sqlite_master WHERE name='inbox'"):
        rows = db.query("SELECT account_id,peer_id FROM inbox WHERE run_id=? AND source=? AND audience=? LIMIT 1",
                        (rid, source, audience))
        if rows:
            scope.update(accountId=rows[0]["account_id"], peerId=rows[0]["peer_id"])

    # QQ ingress has a conversation lease. A local chat has none, so bind
    # reads to the same policy through all subsequent prepares and page reads.
    owner_read = None
    read_withdrawn = False

    def cancelled(*, refresh=False):
        nonlocal read_withdrawn
        if refresh and owner_read is not None and not read_withdrawn:
            read_withdrawn = owner_read != qq_forwards.owner_binding()
        return read_withdrawn or checkpoint.generation() != gen or checkpoint.pi_revoked(rid) or _event_revoked(validate_event, refresh=refresh)

    model_boundaries = source == "meeting" or instant_message
    presenter = ReplyPresenter(gen, at, "im" if remote else source, presentation, cancelled)
    final_message: str | None = None

    round_limit = MAX_ROUNDS
    qq_progress = qq_output.ReplyProgress() if source == 'qq' else None
    prefix_scope = None if observation_only else foreground_scope(source, audience, gen, rid)
    round_text = ""
    ack_only = False
    game_yielded = False
    released = False
    held_lock = False
    first_round = True
    prepared_count = 0
    page_rounds = 0
    budget = RequestBudget(cfg, messages, audience, prefix_scope, cancelled)
    if source == "qq":
        from .qq_projection import fit_current
        fit_current(messages, tools, budget.limits.safe, reading_forward=reading_forward)
    callback = pi_transport.callback_model()
    image_extras = {}
    latest_game_read = None
    read_game_this_step = False
    latest_window_read = None
    latest_window_source = None
    staged_window_read = None
    projected_window_read = None
    live_tools = tools
    stream_local = False
    filtered = False
    settings_events = []
    stage_events = []
    refresh_preferences = False

    def delta(text):
        nonlocal round_text
        if instant_message:
            # A provider can emit commentary before the first tool-call delta.
            # Only the completed assistant message identifies the public text.
            return
        round_text += text
        if not ack_only and text:
            yield from presenter.push(text)

    admitted_session_reads = set()

    def game_snapshot(row):
        return (row.get("role") == "system" and isinstance(row.get("content"), str)
                and row["content"].startswith(computer_tools.GAME_EVENT_PREFIX))

    def final_phone_step():
        return bool(qq_progress and qq_progress.active and prepared_count == round_limit - 1)

    def current_catalog():
        if ack_only or game_yielded or desktop.finish or final_phone_step():
            return []
        return tools if first_round else declarations()

    def prepare(params):
        nonlocal held_lock, first_round, prepared_count, live_tools, ack_only, round_text, stream_local, round_limit
        nonlocal read_game_this_step, staged_window_read, projected_window_read
        if source == "qq" and final_message == "":
            from .qq_delivery import delivery_outcome
            if delivery_outcome(rid) is not None:
                return {"stop":True}
        # A successful tool request can bind a window midway through this turn.
        # Extend the existing budget once, never restart the counter or infer a
        # grant from provider text. Execution still checks every live capability.
        if source == "meeting" and audience == "owner" and not observation_only:
            if minecraft.binding and "game.observe" in minecraft.permissions:
                round_limit = max(round_limit, INSPECTION_ROUNDS)
            elif native_control.target:
                granted = (native_control.grant or {}).get("capabilities", ())
                if "observe" in granted:
                    ceiling = INTERACTION_ROUNDS if "interact" in granted else INSPECTION_ROUNDS
                    round_limit = max(round_limit, ceiling)
        if prepared_count >= round_limit:
            if game_event:
                return {"stop":True}
            raise llm.LlmError(f"llm produced no response within {round_limit} rounds")
        if game_yielded and (game_event or round_text.strip()):
            return {"stop":True}
        if game_yielded:
            ack_only = True
        image_receipt = False
        if not first_round or params["messages"] != messages:
            # Pi replays the initial system rows. Keep the local event after
            # a recapture or retirement, without touching the fresh tool read.
            current_scene = next((row["content"] for row in messages if game_snapshot(row)), None) if game_event else None
            rows = []
            for row in params["messages"]:
                row = dict(row)
                if current_scene and game_snapshot(row):
                    row["content"] = current_scene
                if row.get("role") == "assistant" and model_boundaries and isinstance(row.get("content"), str):
                    row["content"] = continuation_text(row["content"])
                rows.append(row)
                if row.get("role") == "tool":
                    rows.extend(image_extras.get(row.get("tool_call_id"), ()))
            handoff.project(rows)
            if latest_window_read is not None:
                # Image bytes are one-use. A facts lookup or retry can produce
                # another model request without another observation. Keep the
                # effect receipt and read-only crop baseline, not input authority.
                reused = latest_window_read == projected_window_read
                if reused:
                    native_control.retire_input()
                image_receipt = computer_tools.retire_window_reads(rows, None if reused else latest_window_read)
            if latest_game_read is not None:
                # Two reads in one Pi batch arrive here together. The first
                # was never present in the old projection at dispatch time.
                keep = latest_game_read
                if game_event and not getattr(messages, 'game_observation_retired', True):
                    # A fresh event recaptured after budget recovery is newer
                    # than any of the outstanding tool reads.
                    keep = None
                computer_tools.retire_game_observations([
                    row for row in rows if row["role"] == "assistant"
                    or row["role"] == "tool"
                ], latest_id=keep)
            if isinstance(messages, prompt_projection.ContextMessages):
                messages.apply_pi_projection(rows, folded=params.get("folded", False))
            else:
                messages[:] = rows
        if isinstance(messages, prompt_projection.ContextMessages) and (refresh_preferences or messages.compact_performance):
            messages.refresh()
        if reading_forward:
            if not any(m.get("role") == "system" and m.get("content") == qq_forwards.NOTICE for m in messages):
                messages.insert(0, {"role": "system", "content": qq_forwards.NOTICE})
        domain_tools = current_catalog()
        checking = direct_owner and latest_window_read is not None and native_control.pending_readback()
        projected_receipt = computer_tools.window_receipt(messages, latest_window_read) if checking else None
        if checking and not projected_receipt:
            # Keep the tool catalog matching Pi's compaction preflight. Tell
            # the model the result is incomplete and reserve this cue now.
            messages.append({"role":"system", "content":
                "A desktop action's readback is missing. Never repeat the action. "
                "Only check the current state once if allowed, or ask the player."})
        # Pi applies one grammar to the journal and spoken deltas. The
        # synthetic provider must use that path too, including after release.
        stream_local |= source == "meeting" and any(
            t.get("function", {}).get("name") in computer_tools.NAMES for t in domain_tools
        )
        if ack_only:
            messages.append({"role":"system","content":"Your accepted gameplay task is now running locally. End this turn with a brief natural acknowledgement, without claiming completion. Do not poll or issue further actions; the body will report an outcome."})
        # Reserve the final bounded QQ step for a recipient-facing response.
        finish_qq = final_phone_step()
        if finish_qq or desktop.finish:
            messages.append({"role": "system", "content": desktop.finish or qq_output.FINAL_REPLY})
        # The packaged sidecar offers only native read-only factories for this scope.
        # The host decides anew at every request and again immediately before reading.
        native_names = set(params.get("nativeReads", ()))
        domain_names = {d["function"]["name"] for d in domain_tools}
        if desktop.review_only and domain_names.intersection({"computer_request", "computer_observe", "screen_observe"}):
            messages.append({"role": "system", "content": REVIEW_ONLY_NOTICE})
        native_reads = [d for d in params.get("tools", ()) if d["function"]["name"] in native_names - domain_names]
        admitted_session_reads.clear()
        if not remote and not ack_only and not finish_qq and not desktop.finish and not observation_only and not intro.restricted():
            admitted_session_reads.update(d["function"]["name"] for d in native_reads)
        live_tools = [] if ack_only else domain_tools + [d for d in native_reads if d["function"]["name"] in admitted_session_reads]
        while not runtime.reasoning_lock.acquire(timeout=.1):
            if cancelled():
                return {"stop":True}
        held_lock = True
        if cancelled(refresh=True):
            return {"stop":True}
        clock = runtime.opening_clock(rid) if first_round and direct_owner else None
        clock_messages = [{"role": "system", "content": clock}] if clock else []
        excess, pending_observation = budget.prepare(
            live_tools, can_recover=params.get("canRecover"), game_event=game_event,
            compact_catalog=direct_owner and player_images and presenter.presentation, clock=clock_messages,
        )
        if excess:
            runtime.reasoning_lock.release()
            held_lock = False
            return {"compactBy": excess}
        if cancelled(refresh=True):
            return {"stop":True}
        if checking and not native_control.check_readback_delivery(projected_receipt):
            # Enforce this at dispatch even if the model ignores the cue.
            # Future catalog previews use the same, narrower guard.
            desktop.uncertain = True
        first_round = False
        prepared_count += 1
        read_game_this_step = False
        round_text = ""
        budget.measured = copy.deepcopy(list(messages))
        # A timeout can remove pixels before budgeting. Pi can also replace
        # a receipt with a page reference. The original tool result, independent
        # of both views, records whether this step must still have a frame.
        staged = staged_window_read is not None and staged_window_read == latest_window_read
        expects_pixels = pending_observation or staged or image_receipt or (prepared_count == 1 and initial_frame)
        projection = computer_tools.project(messages, cfg, live_tools, materialize=True,
                                            require_observation=expects_pixels)
        if staged or image_receipt:
            projected_window_read = latest_window_read
            staged_window_read = None
            if not image_receipt:
                # The image can still answer a question. Without its coordinate
                # mapping in the same step it cannot authorize an action.
                native_control.retire_input()
        if targets is not None:
            # A budget recovery may have recaptured the event after Pi replay.
            # Only that fresh event can replace the retired tool observation.
            event_live = game_event and not getattr(messages, "game_observation_retired", False)
            targets.publish(projection, None if event_live else latest_game_read,
                            computer_tools.GAME_EVENT_PREFIX if event_live else None)
        if latest_window_source == "computer_observe":
            # Only the original tool receipt, on this provider step, can unlock input.
            receipt = computer_tools.window_receipt(projection, latest_window_read)
            if receipt and receipt.get("pixelsFollow") is False:
                native_control.publish_status(receipt.get("version"))
        handoff.delivered(projection)
        if clock and cancelled():
            return {"stop":True}
        if clock and runtime.opening_clock(rid, consume=True):
            # Only this provider request sees the snapshot. Pi's journal and
            # tool continuations use the base messages.
            index = next((i for i, row in enumerate(projection) if row["role"] != "system"), len(projection))
            projection[index:index] = clock_messages
            budget.transient_clock = True
        else:
            budget.transient_clock = False
        return {"messages":projection, "tools":live_tools, "bindings":capability.extension_bindings(domain_tools, ext_tools),
                "readOnlyTools":capability.parallel_reads(domain_tools, ext_tools),
                "callbackModel":callback, "streamLocalOutput":stream_local, "config":model_config}

    def dispatch(call, projection=None):
        nonlocal staged_window_read
        nonlocal released, game_yielded, latest_game_read, latest_window_read, read_game_this_step, latest_window_source
        nonlocal round_limit, reading_forward, owner_read
        name = call["function"]["name"]
        if ((reading_forward and name in memory_writes)
                or ack_only or observation_only or released or game_yielded or desktop.finish or presenter.interrupted or cancelled(refresh=True)
                or not desktop.allows(name) or (name in computer_tools.NAMES and window_scope_changed())
                or name not in {item["function"]["name"] for item in live_tools}):
            return {"role":"tool","tool_call_id":call["id"], "content":json.dumps({"ok":False,"code":"TOOL_UNAVAILABLE"})}
        args = json.loads(call["function"].get("arguments") or "{}")
        if desktop.review_only and name == "computer_request" and (
                args.get("permissions") != ["observe"] or not args.get("view")):
            return {"role":"tool", "tool_call_id":call["id"], "content":json.dumps({
                "ok":False, "code":"DESKTOP_REVIEW_ONLY",
                "error":"Only read the current window with observe permission. Do not repeat a prior input."})}
        if name == "qq_read" and (args.get("operation") == "forward" or "forwardPath" in args):
            # Quoted text and its attachments are evidence for this answer only.
            reading_forward = True
            if direct_owner and owner_read is None:
                owner_read = qq_forwards.owner_binding()
                if owner_read is None:
                    return {"role":"tool","tool_call_id":call["id"],"content":json.dumps({"ok":False,"code":"QQ_FORWARD_UNAVAILABLE"})}
        binding_read = name == "computer_request" and ("control" in args or "view" in args)
        if direct_owner and (name in {"computer_observe", "screen_observe", "computer_release"} or binding_read):
            # A second tool in this packet can replace a frame the model has not seen.
            # Even a successful independent read must not re-enable the original write.
            if native_control.pending_readback():
                desktop.uncertain = True
        if name in {"computer_observe","screen_observe"} or binding_read:
            native_control.retire_input(desktop=name == "screen_observe")
            latest_window_read = call["id"]
            latest_window_source = "computer_observe" if binding_read else name
            computer_tools.discard_observation()
        if (name == "minecraft_action" and read_game_this_step
                and args.get("action") in {"submit","play","follow","chat","resume"}):
            # Arguments in one provider response were fixed before the new
            # observation. Never dispatch an effect based on an unseen read.
            failure = {"ok":False, "code":"MINECRAFT_READ_PENDING",
                       "error":"No action sent. Inspect this batch's observation before choosing an action."}
            return {"role":"tool","tool_call_id":call["id"],"content":json.dumps(failure)}
        if name == "minecraft_action" and args.get("action") == "observe":
            read_game_this_step = True
            latest_game_read = call["id"]
            computer_tools.discard_observation()
            computer_tools.retire_game_observations(messages)
        capture_edge = budget.capture_edge(call, live_tools)
        if capture_edge is None:
            # A denied readback must not leave the previous frame available
            # to a second action in this same precomputed batch.
            if name in {"computer_observe", "screen_observe", "computer_action"} or binding_read:
                native_control.retire_input(desktop=True)
            released = game_event
            failure = {"ok": False, "code": "COMPUTER_CONTEXT_CAPACITY",
                       "error": "Observation was not captured. Do not claim pixels or retry mutations."}
            return {"role": "tool", "tool_call_id": call["id"], "content": json.dumps(failure)}
        if cancelled(refresh=True):
            raise llm.LlmError("cancelled")
        bindings = capability.extension_bindings(live_tools, ext_tools)
        # A replaced Mod is a normal withdrawal. Its executor checks the exact
        # package binding and returns an unavailable receipt to Pi.
        if projection is not None and not name.startswith("mod_settings_") and bindings.get(name) != projection:
            raise llm.LlmError("Mismatched Pi extension binding")
        kind = None
        if stage_proof is not None and runtime.owns_local_run(rid):
            kind = stage_activity.category(name, extension=bindings.get(name, "").startswith("mcp."),
                                           game_window=game_generation is not None)
        if kind:
            # No transaction, ContextVar token or dispatch lock spans an SSE yield.
            yield stage_activity.activity(kind, "started")
            if (not runtime.owns_local_run(rid) or cancelled(refresh=True)
                    or name in computer_tools.NAMES and window_scope_changed()):
                raise llm.LlmError("cancelled")
        with (desktop.dispatch() if name in ('computer_request','computer_release','computer_action') else nullcontext(),
              mcp.observe_call() if kind == "tools" else nullcontext() as mcp_status,
              memory.source_scope(checkpoint.run_event_ids(gen, at), generation=gen),
              computer_tools.capture_scope(capture_edge), capability.projection_owner(projection),
              minecraft_targets.projected_targets(targets),
              preferences_tools.invocation(rid if local_preferences else None, gen, name, settings_events.append,
                                           session=runtime, notify=settings.notify)):
            if remote or game_event:
                result = run_call(call, ext_tools, origin="im" if remote else "minecraft_event")
            else:
                result = run_call(call, ext_tools)
        try:
            content = json.loads(result["content"])
        except (TypeError, ValueError):
            content = None
        if owner_read is not None and cancelled(refresh=True):
            return {"role":"tool","tool_call_id":call["id"],"content":json.dumps({"ok":False,"code":"TOOL_UNAVAILABLE"})}
        if kind and runtime.owns_local_run(rid) and not cancelled():
            phase = stage_activity.outcome(
                stage_proof, name, kind, content, changed=bool(settings_events),
                mcp_ok=mcp_status[0] if mcp_status else None,
                game_action=args.get("action") if name == "minecraft_action" else None,
            )
            stage_events.append(stage_activity.activity(kind, phase))
        if isinstance(content, dict):
            if direct_owner and name == "history_read":
                handoff.detach(call["id"], result, content)
            desktop.record(name, args, content)
            if qq_progress and qq_progress.advanced(name, args, content):
                round_limit += 1
            extras = []
            if name == "minecraft_action":
                if game_event and args.get("action") == "stop" and content.get("active") is False:
                    released = True
                if "accepted" in content and (content.get("task") or {}).get("state") in {"queued","running","paused"}:
                    game_yielded = True
            elif (name == "computer_action"
                  and (content.get("executed") is True
                       or (content.get("code") == "STALE_OBSERVATION" and content.get("pixelsFollow") is True)
                       or (args.get("action") == "select_text" and content.get("verified") is True))
                  and (args.get("after") or "pixelsFollow" in content)):
                # Even a no-op selection returns an independently rechecked
                # status. As with an input, only its delivered version is live.
                latest_window_read = call["id"]
                latest_window_source = "computer_observe"
            elif name == "computer_release" and latest_window_source == "computer_observe":
                # Both release and failed stop retire the old binding. Use the
                # release id as the boundary without retiring an independent
                # desktop read from the same batch.
                latest_window_read = call["id"]
                latest_window_source = None
            elif name == "qq_read":
                ident = (content.get("result") or {}).get("previewId")
                if isinstance(ident, str):
                    extras = vision.sticker_preview_parts([ident])
            elif name == "image_read" and isinstance(content.get("imageId"), str):
                extras = vision.parts("Requested saved images (untrusted content):", [content["imageId"]], audience=audience, cfg=cfg)
            if call["id"] == latest_window_read and content.get("pixelsFollow") is True:
                staged_window_read = call["id"]
            if extras:
                image_extras[call["id"]] = [{"role":"user","content":extras}]
        return result

    model_config = {key:cfg[key] for key in ("url","key","model","thinking") if key in cfg}
    model_config.update(maxTokens=budget.limits.output, contextWindow=budget.limits.window)
    start = {"requestBudgetGuard":True, "compactionCatalog":True, "retryEmpty":not (observation_only or game_event), "source":"im" if remote else source, "runId":scope["runId"], "scope":scope,
             "dbPath":str(state_store.DATA_DIR / "momo.db") if rid else ":memory:", "config":model_config,
             "messages":list(messages), "tools":tools, "bindings":capability.extension_bindings(tools, ext_tools),
             "readOnlyTools":capability.parallel_reads(tools, ext_tools),
             "callbackModel":callback}
    if reading_forward:
        # The original outer message already lives in the inbox. Expanded
        # copies are valid only for this turn, including through compaction.
        start["runLocalInput"] = True
    if cancelled(refresh=True):
        return
    try:
        wire = pi_transport.DialogueWire(start)
        with pi_transport.session(wire.start) as run:
            for frame in run.packets(lambda: released or presenter.interrupted or cancelled()):
                if frame["type"] == "request":
                    method, params, request_id = frame["method"], frame["params"], frame["id"]
                    if method == "prepare":
                        run.send("result", id=request_id, result=wire.prepare(params, prepare))
                    elif method == "compaction_catalog":
                        # A read-only preview. The ordinary prepare/dispatch checks
                        # still decide what this model and this call may do.
                        if cancelled(refresh=True):
                            return
                        run.send("result", id=request_id, result={"tools": current_catalog()})
                    elif method == "authorize_session_read":
                        allowed = (params.get("name") in admitted_session_reads and not ack_only and
                                   not observation_only and not intro.restricted() and
                                   not released and not presenter.interrupted and not cancelled(refresh=True))
                        run.send("result", id=request_id, result={"allowed":allowed})
                    elif method == "tool":
                        result = yield from dispatch(params["call"], params.get("projection"))
                        run.send("result", id=request_id, result=result)
                        yield from stage_events
                        stage_events.clear()
                        for event in settings_events:
                            patch = event["patch"]
                            general = patch.get("general", {})
                            state["settings"]["general"].update(general)
                            if "avatarId" in patch:
                                state["avatarId"] = patch["avatarId"]
                                # An outfit swap keeps the actor, expression and revision.
                                # Never create a stage for a headless turn.
                                if on_stage(presenter.presentation):
                                    presenter.presentation = {**presenter.presentation, "avatarId": patch["avatarId"]}
                                    if isinstance(messages, prompt_projection.ContextMessages):
                                        messages.presentation = presenter.presentation
                            refresh_preferences |= "avatarId" in patch or any(key in general for key in preferences_tools.LANGUAGE_KEYS)
                            yield event
                        settings_events.clear()
                    elif method == "model" and callback:
                        usage, reasoning = {}, {}
                        for chunk in llm.chat_stream(cfg, params["messages"], tools=live_tools,
                                                     usage_out=usage, reasoning_out=reasoning, cancelled=cancelled):
                            if cancelled():
                                return
                            if chunk["type"] == "text" and not stream_local:
                                yield from delta(str(chunk["delta"]))
                            run.send("chunk", id=request_id, chunk=chunk)
                        run.send("result", id=request_id, result={"usage":usage, "reasoning":reasoning})
                    else:
                        raise llm.LlmError("Unexpected Pi harness callback")
                    continue
                if frame["type"] == "done":
                    if instant_message and frame.get("stopReason") != "stop":
                        raise llm.LlmError("IM response did not finish")
                    break
                if frame["type"] != "event":
                    continue
                event = frame["event"]
                if event["type"] == "compaction_metric":
                    # Diagnostics carry only counters; private messages, model
                    # configuration and candidate summaries stay out of logs.
                    metric = event.get("metric", {})
                    fields = {key: metric[key] for key in
                              ("tokens","waitedMs","hard","offloaded","rejected","published")
                              if type(metric.get(key)) in (int,float,bool)}
                    logging.getLogger(__name__).debug("Pi compaction boundary", extra={"pi_compaction": fields})
                elif event["type"] == "message_update" and (not callback or stream_local):
                    update = event["assistantMessageEvent"]
                    if update["type"] == "text_delta":
                        yield from delta(update["delta"])
                if event["type"] == "message_end" and event["message"].get("role") == "assistant":
                    if held_lock:
                        runtime.reasoning_lock.release()
                        held_lock = False
                    msg = event["message"]
                    if msg.get("stopReason") == "error":
                        raise llm.LlmError(msg.get("errorMessage") or "Pi model request failed")
                    if msg.get("stopReason") == "aborted" or cancelled():
                        return
                    call_names = [part.get("name") for part in msg.get("content", ()) if part.get("type") == "toolCall"]
                    has_calls = bool(call_names)
                    if ("harness_result_read" in admitted_session_reads and page_rounds < MAX_ROUNDS
                            and has_calls and all(name == "harness_result_read" for name in call_names)):
                        # Only a page-only continuation earns another opportunity to finish.
                        prepared_count -= 1
                        page_rounds += 1
                    if instant_message:
                        final_message = None
                        if not has_calls and msg.get("stopReason") == "stop":
                            from .qq_output import recipient_text
                            final_message = recipient_text("".join(
                                part["text"] for part in msg.get("content", ())
                                if part.get("type") == "text" and isinstance(part.get("text"), str)
                            ))
                    if has_calls and observation_only:
                        raise llm.LlmError("Observation reactions cannot execute actions")
                    filtered = msg.get("filtered") is True
                    if ack_only:
                        yield from presenter.push(round_text)
                        break
                    if has_calls and source == "meeting":
                        yield from presenter.finish_model_output()
                    budget.record_usage(live_tools, msg.get("usage") or {})
        if cancelled() or released or presenter.interrupted:
            return
        if instant_message and final_message:
            round_text = final_message
            yield from presenter.push(final_message)
        yield from presenter.flush()
        if instant_message and not cancelled(refresh=True):
            yield from presenter.phone_draft(lambda text: runtime.set_phone_draft(current_run.get(), 0, text, "typing"))
        if not instant_message and not presenter.sequence and not round_text.strip() and not (observation_only or game_event or game_yielded):
            yield _error("llm returned invalid tool markup" if filtered else
                         f"llm produced no response within {prepared_count} rounds")
        budget.record_request(live_tools)
    except pi_transport.HarnessDisconnected:
        raise
    except (llm.LlmError, vision.VisionError) as error:
        if cancelled() or released or presenter.interrupted:
            return
        if game_event and str(error) in CONTEXT_CAPACITY_ERRORS | {"computer.budget","computer.observationExpired"}:
            computer_tools.discard_observation()
            return
        yield _error(str(error))
    finally:
        if held_lock:
            runtime.reasoning_lock.release()
        if direct_owner:
            # All provider steps and streamed output have settled. In
            # particular, do not retire a one-use image or a painted guide at
            # the tool result boundary, before Pi can deliver the explanation.
            native_control.finish_turn(desktop, disconnected=_event_revoked(validate_event))
            native_control.finish_selection(rid)
            native_control.finish_live(rid)


def _error(message: str) -> ErrorEvent:
    return {"t": "error", "message": message, "service": "llm"}
