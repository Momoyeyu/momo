"""Own a conversation turn and broker Pi requests under its domain authority."""

from __future__ import annotations

from typing import Iterator

from ..core import llm, mcp
from ..core.reply_boundaries import continuation_text
from ..core import db
from ..core.state import load as load_state
from ..models import ChatMessage, ErrorEvent, State, TurnEvent
from . import checkpoint, compress, intro, memory, onboarding, pi_transport, prompt_projection, vision
from .capability import TOOLS, builtin_names, run_call
from .reply_presentation import ReplyPresenter, clean_game_acknowledgement

MAX_ROUNDS = 5
CONTEXT_CAPACITY_ERRORS = {
    'Context capacity reached; please retry after maintenance',
    'Current turn exceeds the configured context budget',
}

# ==================== 主流程 ====================


def _event_revoked(validate_event, *, refresh=False):
    if validate_event is None:return False
    from .coordinator import CoordinationError
    try:validate_event(refresh=refresh)
    except (ValueError,CoordinationError):return True
    return False


def run_turn(text, presentation=None, first_meeting=False, *, run_id=None, source="meeting", external_message_id=None, audience="owner", retry_of=None, plugin_context=None, expected_generation=None, image_ids=None, image_note=None, observation=None, validate_event=None):
    # ASGI may resume successive next() calls under different Context objects.
    # Bind privacy for each step, not across a suspended generator yield.
    from .dialogue_input import DialogueInput
    speech = []
    if isinstance(text, DialogueInput):
        speech = text.speech
        image_ids = text.images
        image_note = '\n'.join(text.notes)
        text = text.text
    iterator = _run_turn(text, presentation, first_meeting, run_id=run_id, source=source, external_message_id=external_message_id, retry_of=retry_of, plugin_context=plugin_context, expected_generation=expected_generation, image_ids=image_ids, image_note=image_note, speech=speech, observation=observation,validate_event=validate_event)
    sticker_previews = {}
    try:
        while True:
            with checkpoint.audience_scope(audience, exclude_run=retry_of), memory.audience_scope(audience), vision.sticker_preview_scope(sticker_previews):
                try:
                    event = next(iterator)
                except StopIteration:
                    return
            yield event
    finally:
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
    observation=None,
    validate_event=None,
) -> Iterator[TurnEvent]:
    """一回合：yield 增量/错误事件（结束即返回）。流程见 services/turn.py。"""
    gen = checkpoint.generation() if expected_generation is None else expected_generation
    if checkpoint.generation() != gen or _event_revoked(validate_event,refresh=True):
        return
    if source == "meeting":
        onboarding.status()  # Only local input participates in first-meeting identity.
    state = load_state()
    # Capture before building the prompt: a load/new session during assembly
    # must invalidate the whole turn, not authorize its old context in a new scene.
    at = db.now_iso()
    if source != "meeting":
        presentation = None
    image_ids = image_ids or []
    model_text = "\n".join([text, *(speech or [])])
    if source == "qq":
        from .qq_context import model_input
        model_text = model_input(run_id, model_text)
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
            vision.bind(checkpoint.current_run(gen, at), image_ids, checkpoint.audience())
        direction = onboarding.resolve(text, gen, at, allow_new=first_meeting) if source == "meeting" and observation is None else None
        if direction:
            messages.insert(-1, {"role": "system", "content": direction})
        game_event=observation is not None and observation.get('kind')=='minecraft'
        from contextlib import nullcontext
        tool_scope=nullcontext(mcp.ExtTools()) if game_event else mcp.open_tools(
            state["settings"]["extensions"] if source == "meeting" and checkpoint.audience() == "owner" and not intro.restricted() else [], [] if intro.restricted() else builtin_names())
        with tool_scope as ext_tools:
            for event in react(
                messages, ext_tools, state, gen, at, presentation, source=source,
                observation_only=observation is not None and not game_event, game_event=game_event,
                validate_event=validate_event, player_text=bool(model_text.strip()), player_images=bool(image_ids),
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
        if source == "meeting":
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


# ==================== 节点实现 ====================


def _fit_pending_observation(messages,cfg,tools,*,game_event,cancelled):
    from . import computer_tools
    try:
        computer_tools.fit_observation(messages,cfg,tools)
    except vision.VisionError as error:
        refresh=getattr(messages,'refresh_observation',None)
        if str(error)!='computer.budget' or not game_event or refresh is None:raise
        # Maintenance may outlive a frame's authority/TTL. Discard it first,
        # reserve only dimensions, then capture a new authorized world snapshot.
        computer_tools.discard_observation()
        reservation=computer_tools._observation_message('momo-observation:pending',512,512)
        compress.guard_request(cfg,messages,tools,cancelled=cancelled,extra_messages=[reservation])
        if cancelled():raise llm.LlmError('Context preparation cancelled')
        refresh()
        computer_tools.fit_observation(messages,cfg,tools)
    return computer_tools.observation_budget()


def react(
    messages: list[ChatMessage],
    ext_tools: mcp.ExtTools,
    state: State,
    gen: int,
    at: str,
    presentation: dict | None = None,
    *, source="meeting", observation_only=False,game_event=False,validate_event=None,
    player_text=False, player_images=False,
) -> Iterator[TurnEvent]:
    """Present Pi's event stream and serve scoped model-input and domain callbacks."""
    import copy
    import json
    import logging
    import uuid
    from ..core import state as state_store
    from . import capability, computer_tools, preferences_tools
    from .context_policy import Budget, Policy, PrefixUpperBound, estimate, estimate_request, fingerprint
    from .coordinator import runtime, current_run
    from .minecraft import minecraft
    from .native_control import native_control
    from .prefix_budget import foreground_scope, measured_prefixes

    cfg = state["settings"]["llm"]
    budget = Budget.from_config(cfg)
    audience = checkpoint.audience()
    rid = checkpoint.current_run(gen, at)
    direct_owner = source == "meeting" and audience == "owner" and not (observation_only or game_event)
    local_preferences = direct_owner and player_text

    def declarations():
        return capability.declarations(ext_tools, source=source, base=TOOLS, restricted=intro.restricted(),
                                       game_event=game_event, observation_only=observation_only,
                                       local_settings=local_preferences and runtime.owns_local_run(rid))

    tools = declarations()
    scope = {"runId": rid or uuid.uuid4().hex, "generation": gen, "audience": audience,
             "configId": fingerprint({"llm": cfg, "tools": tools})}
    if source == "qq" and rid and db.query("SELECT 1 FROM sqlite_master WHERE name='inbox'"):
        rows = db.query("SELECT account_id,peer_id FROM inbox WHERE run_id=? AND source='qq' LIMIT 1", (rid,))
        if rows:
            scope.update(accountId=rows[0]["account_id"], peerId=rows[0]["peer_id"])

    def cancelled(*, refresh=False):
        return checkpoint.generation() != gen or checkpoint.pi_revoked(rid) or _event_revoked(validate_event, refresh=refresh)

    model_boundaries = source in {"meeting", "qq"}
    presenter = ReplyPresenter(gen, at, source, presentation, cancelled)
    qq_final_text: str | None = None

    round_limit = MAX_ROUNDS
    prefix_scope = None if observation_only else foreground_scope(source, audience, gen, rid)
    if source == "meeting" and not observation_only:
        if minecraft.binding and "game.modify" in minecraft.permissions:
            round_limit = 12
        elif native_control.target and native_control.grant and "interact" in native_control.grant.get("capabilities", []):
            round_limit = 24

    round_text = ""
    ack_only = False
    game_yielded = False
    released = False
    held_lock = False
    first_round = True
    prepared_count = 0
    page_rounds = 0
    measured = None
    measured_with_clock = False
    callback = pi_transport.callback_model()
    image_extras = {}
    retired = {}
    live_tools = tools
    settings_events = []
    refresh_preferences = False

    def delta(text):
        nonlocal round_text
        if source == "qq":
            # A provider can emit commentary before the first tool-call delta.
            # Only the completed assistant message identifies the public text.
            return
        round_text += text
        if not ack_only:
            yield from presenter.push(text)

    admitted_session_reads = set()
    def prepare(params):
        nonlocal held_lock, first_round, prepared_count, measured, measured_with_clock, live_tools, ack_only, round_text
        if source == "qq" and qq_final_text == "":
            from .qq_delivery import delivery_outcome
            if delivery_outcome(rid) is not None:
                return {"stop":True}
        if prepared_count >= round_limit:
            if game_event:
                return {"stop":True}
            raise llm.LlmError(f"llm produced no response within {round_limit} rounds")
        if game_yielded and (game_event or round_text.strip()):
            return {"stop":True}
        if game_yielded:
            ack_only = True
        if not first_round or params["messages"] != messages:
            rows = []
            for row in params["messages"]:
                row = dict(row)
                if row.get("role") == "assistant" and model_boundaries and isinstance(row.get("content"), str):
                    row["content"] = continuation_text(row["content"])
                if row.get("role") == "tool" and row.get("tool_call_id") in retired:
                    row = {**row, "content":retired[row["tool_call_id"]]}
                rows.append(row)
                if row.get("role") == "tool":
                    rows.extend(image_extras.get(row.get("tool_call_id"), ()))
            if isinstance(messages, prompt_projection.ContextMessages):
                messages.apply_pi_projection(rows, folded=params.get("folded", False))
            else:
                messages[:] = rows
        if isinstance(messages, prompt_projection.ContextMessages) and (refresh_preferences or messages.compact_performance):
            messages.refresh()
        domain_tools = tools if first_round else declarations()
        if ack_only:
            messages.append({"role":"system","content":"Your accepted gameplay task is now running locally. End this turn with a brief natural acknowledgement, without claiming completion. Do not poll or issue further actions; the body will report an outcome."})
        # The packaged sidecar offers only native read-only factories for this scope.
        # The host decides anew at every request and again immediately before reading.
        native_names = set(params.get("nativeReads", ()))
        domain_names = {d["function"]["name"] for d in domain_tools}
        native_reads = [d for d in params.get("tools", ()) if d["function"]["name"] in native_names - domain_names]
        admitted_session_reads.clear()
        if not ack_only and not observation_only and not intro.restricted():
            admitted_session_reads.update(d["function"]["name"] for d in native_reads)
        live_tools = [] if ack_only else domain_tools + [d for d in native_reads if d["function"]["name"] in admitted_session_reads]
        if prefix_scope:
            measured_prefixes.restore(messages, cfg, live_tools, prefix_scope)
        while not runtime.reasoning_lock.acquire(timeout=.1):
            if cancelled():
                return {"stop":True}
        held_lock = True
        if cancelled(refresh=True):
            return {"stop":True}
        clock = runtime.opening_clock(rid) if first_round and direct_owner else None
        clock_messages = [{"role": "system", "content": clock}] if clock else []
        reservation = computer_tools.observation_budget()
        if (direct_owner and player_images and presenter.presentation
                and isinstance(messages, prompt_projection.ContextMessages)
                and not messages.compact_performance and not intro.restricted()
                and estimate_request(messages, live_tools, extra_messages=[*reservation, *clock_messages]) > budget.safe):
            messages.compact_performance = True
            messages.refresh()
        if isinstance(messages, prompt_projection.ContextMessages):
            messages.fit_images = lambda: vision.fit_history(messages, cfg, live_tools, extra_messages=[*reservation, *clock_messages])
        vision.fit_history(messages, cfg, live_tools, extra_messages=[*reservation, *clock_messages])
        # Fit scoped pixels before asking Pi to shrink the journal. A rejected
        # prepare consumes neither a model round nor an observation reservation.
        can_recover = params.get("canRecover") and budget.output < budget.window
        if can_recover and reservation:
            try:
                computer_tools.fit_observation(messages, cfg, live_tools)
                reservation = computer_tools.observation_budget()
            except vision.VisionError as error:
                if str(error) != "computer.budget":
                    raise
        if can_recover:
            excess = estimate_request(messages, live_tools, extra_messages=[*reservation, *clock_messages]) - budget.safe
            if excess > 0:
                runtime.reasoning_lock.release()
                held_lock = False
                return {"compactBy":excess}
        if reservation and not can_recover:
            reservation = _fit_pending_observation(messages, cfg, live_tools, game_event=game_event, cancelled=cancelled)
            if not reservation:
                raise vision.VisionError("computer.observationExpired")
            if estimate_request(messages, live_tools, extra_messages=reservation) > budget.safe:
                raise vision.VisionError("computer.budget")
        compress.guard_request(cfg, messages, live_tools, cancelled=cancelled, extra_messages=[*reservation, *clock_messages])
        if cancelled(refresh=True):
            return {"stop":True}
        first_round = False
        prepared_count += 1
        round_text = ""
        measured = copy.deepcopy(list(messages))
        projection = computer_tools.project(messages, cfg, live_tools, materialize=True, require_observation=bool(reservation))
        if clock and cancelled():
            return {"stop":True}
        if clock and runtime.opening_clock(rid, consume=True):
            # Only this provider request sees the snapshot. Pi's journal and
            # tool continuations use the base messages.
            index = next((i for i, row in enumerate(projection) if row["role"] != "system"), len(projection))
            projection[index:index] = clock_messages
            measured_with_clock = True
        else:
            measured_with_clock = False
        return {"messages":projection, "tools":live_tools, "bindings":capability.extension_bindings(domain_tools, ext_tools),
                "readOnlyTools":capability.parallel_reads(domain_tools, ext_tools),
                "callbackModel":callback, "config":model_config}

    def dispatch(call, projection=None):
        nonlocal released, game_yielded
        name = call["function"]["name"]
        if (ack_only or observation_only or released or presenter.interrupted or cancelled(refresh=True)
                or name not in {item["function"]["name"] for item in live_tools}):
            return {"role":"tool","tool_call_id":call["id"], "content":json.dumps({"ok":False,"code":"TOOL_UNAVAILABLE"})}
        args = json.loads(call["function"].get("arguments") or "{}")
        if name == "minecraft_action" and args.get("action") == "observe":
            computer_tools.retire_game_observations(messages)
            for row in messages:
                if row.get("role") == "tool" and isinstance(row.get("content"),str) and '"superseded":' in row["content"]:
                    retired[row["tool_call_id"]] = row["content"]
        capture_edge = 1536
        if computer_tools.capture_budget(call, capture_edge):
            for capture_edge in (1536, 1024, 512):
                reservation = computer_tools.capture_budget(call, capture_edge)
                vision.fit_history(messages, cfg, live_tools, extra_messages=reservation)
                if isinstance(messages, prompt_projection.ContextMessages):
                    messages.fit_images = lambda: vision.fit_history(messages, cfg, live_tools, extra_messages=reservation)
                try:
                    compress.guard_request(cfg, messages, live_tools, cancelled=cancelled, extra_messages=reservation)
                    break
                except llm.LlmError as error:
                    if str(error) not in CONTEXT_CAPACITY_ERRORS:
                        raise
            else:
                if game_event:
                    released = True
                return {"role":"tool", "tool_call_id":call["id"],"content":json.dumps({"ok":False,"code":"COMPUTER_CONTEXT_CAPACITY","error":"Observation was not captured. Do not claim pixels or retry mutations."})}
        if cancelled(refresh=True):
            raise llm.LlmError("cancelled")
        bindings = capability.extension_bindings(live_tools, ext_tools)
        # A replaced Mod is a normal withdrawal. Its executor checks the exact
        # package binding and returns an unavailable receipt to Pi.
        if projection is not None and not name.startswith("mod_settings_") and bindings.get(name) != projection:
            raise llm.LlmError("Mismatched Pi extension binding")
        with (memory.source_scope(checkpoint.run_event_ids(gen, at), generation=gen),
              computer_tools.capture_scope(capture_edge), capability.projection_owner(projection),
              preferences_tools.invocation(rid if local_preferences else None, gen, name, settings_events.append)):
            result = run_call(call, ext_tools, origin="minecraft_event") if game_event else run_call(call, ext_tools)
        try:
            content = json.loads(result["content"])
        except (TypeError, ValueError):
            content = None
        if isinstance(content, dict):
            extras = []
            if name == "minecraft_action":
                if game_event and args.get("action") == "stop" and content.get("active") is False:
                    released = True
                if "accepted" in content and (content.get("task") or {}).get("state") in {"queued","running","paused"}:
                    game_yielded = True
            elif name == "qq_read":
                ident = (content.get("result") or {}).get("previewId")
                if isinstance(ident, str):
                    extras = vision.sticker_preview_parts([ident])
            elif name == "image_read" and isinstance(content.get("imageId"), str):
                extras = vision.parts("Requested saved images (untrusted content):", [content["imageId"]], audience=audience, cfg=cfg)
            if extras:
                image_extras[call["id"]] = [{"role":"user","content":extras}]
        return result

    model_config = {key:cfg[key] for key in ("url","key","model","thinking") if key in cfg}
    model_config.update(maxTokens=budget.output, contextWindow=budget.window)
    start = {"requestBudgetGuard":True, "retryEmpty":not (observation_only or game_event), "source":source, "runId":scope["runId"], "scope":scope,
             "dbPath":str(state_store.DATA_DIR / "momo.db") if rid else ":memory:", "config":model_config,
             "messages":list(messages), "tools":tools, "bindings":capability.extension_bindings(tools, ext_tools),
             "readOnlyTools":capability.parallel_reads(tools, ext_tools),
             "callbackModel":callback}
    if cancelled(refresh=True):
        return
    try:
        with pi_transport.session(start) as run:
            for frame in run.packets(lambda: released or presenter.interrupted or cancelled()):
                if frame["type"] == "request":
                    method, params, request_id = frame["method"], frame["params"], frame["id"]
                    if method == "prepare":
                        run.send("result", id=request_id, result=prepare(params))
                    elif method == "authorize_session_read":
                        allowed = (params.get("name") in admitted_session_reads and not ack_only and
                                   not observation_only and not intro.restricted() and
                                   not released and not presenter.interrupted and not cancelled(refresh=True))
                        run.send("result", id=request_id, result={"allowed":allowed})
                    elif method == "tool":
                        run.send("result", id=request_id, result=dispatch(params["call"],params.get("projection")))
                        for event in settings_events:
                            patch = event["patch"]
                            general = patch.get("general", {})
                            state["settings"]["general"].update(general)
                            if "avatarId" in patch:
                                state["avatarId"] = patch["avatarId"]
                                presenter.presentation = None
                                if isinstance(messages, prompt_projection.ContextMessages):
                                    messages.presentation = None
                            refresh_preferences |= "avatarId" in patch or any(key in general for key in preferences_tools.LANGUAGE_KEYS)
                            yield event
                        settings_events.clear()
                    elif method == "model" and callback:
                        usage, reasoning = {}, {}
                        for chunk in llm.chat_stream(cfg, params["messages"], tools=live_tools,
                                                     usage_out=usage, reasoning_out=reasoning, cancelled=cancelled):
                            if cancelled():
                                return
                            if chunk["type"] == "text":
                                yield from delta(str(chunk["delta"]))
                            run.send("chunk", id=request_id, chunk=chunk)
                        run.send("result", id=request_id, result={"usage":usage, "reasoning":reasoning})
                    else:
                        raise llm.LlmError("Unexpected Pi harness callback")
                    continue
                if frame["type"] == "done":
                    if source == "qq" and frame.get("stopReason") != "stop":
                        raise llm.LlmError("QQ response did not finish")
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
                elif event["type"] == "message_update" and not callback:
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
                    if source == "qq":
                        qq_final_text = None
                        if not has_calls and msg.get("stopReason") == "stop":
                            from .qq_output import recipient_text
                            qq_final_text = recipient_text("".join(
                                part["text"] for part in msg.get("content", ())
                                if part.get("type") == "text" and isinstance(part.get("text"), str)
                            ))
                    if has_calls and observation_only:
                        raise llm.LlmError("Observation reactions cannot execute actions")
                    if ack_only:
                        yield from presenter.push(clean_game_acknowledgement(round_text))
                        break
                    if has_calls and source == "meeting":
                        yield from presenter.finish_model_output()
                    usage = msg.get("usage") or {}
                    raw_usage = {"prompt_tokens":usage.get("input",0) + usage.get("cacheRead",0) + usage.get("cacheWrite",0),
                                 "completion_tokens":usage.get("output",0), "prompt_cache_hit_tokens":usage.get("cacheRead",0)}
                    if measured is not None and raw_usage["prompt_tokens"] > 0:
                        if isinstance(messages, prompt_projection.ContextMessages):
                            prior = (measured, copy.deepcopy(live_tools), raw_usage["prompt_tokens"])
                            messages.usage_anchor = PrefixUpperBound(*prior) if measured_with_clock else prior
                        if prefix_scope:
                            measured_prefixes.remember(measured, cfg, live_tools, prefix_scope, raw_usage["prompt_tokens"])
                    Policy(cfg, audience, live_tools).record_usage(raw_usage)
        if cancelled() or released or presenter.interrupted:
            return
        if source == "qq" and qq_final_text:
            round_text = qq_final_text
            yield from presenter.push(qq_final_text)
        yield from presenter.flush()
        if source == "qq" and not cancelled(refresh=True):
            yield from presenter.qq_draft(lambda text: runtime.set_phone_draft(current_run.get(), 0, text, "typing"))
        if source != "qq" and not presenter.sequence and not round_text.strip() and not (observation_only or game_event or game_yielded):
            yield _error(f"llm produced no response within {round_limit} rounds")
        Policy(cfg, audience, live_tools).record_request(estimate(messages, live_tools))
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


def _error(message: str) -> ErrorEvent:
    return {"t": "error", "message": message, "service": "llm"}
