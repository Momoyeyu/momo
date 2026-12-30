"""POST /api/chat：SSE 端点（ReAct 编排在 services/turn.py）。

事件格式：`data: {...}\n\n`，事件类型见 models.SseEvent。
成功回合末尾发 {"t":"done"}；失败发 {"t":"error"} 后直接结束（不发 done）。
"""

from __future__ import annotations

from contextlib import nullcontext
import json
from threading import Event
import uuid
from typing import Iterator, Literal

from ..services.dialogue_input import DialogueInput
from fastapi import APIRouter, HTTPException, Response
from fastapi.responses import StreamingResponse
from starlette.concurrency import iterate_in_threadpool, run_in_threadpool
from starlette.requests import ClientDisconnect
from anyio import CancelScope, create_task_group
from pydantic import BaseModel, Field, ConfigDict, field_validator, ValidationError

from ..services import checkpoint, memory, turn, onboarding, reply_playback, vision, stage_activity
from ..models import SseEvent
from ..contracts.portraits import Face, PortraitId
from ..services.coordinator import runtime, CoordinationError, current_run

async def _closing_stream(iterator):
    try:
        async for event in iterate_in_threadpool(iterator):
            yield event
    finally:
        # Closing Starlette's threadpool adapter does not close its sync source.
        # Release attention deterministically, including ASGI cancellation.
        with CancelScope(shield=True):
            await run_in_threadpool(iterator.close)


def _stop_desktop(run_id: str) -> None:
    from ..services.native_control import native_control

    with runtime.condition:
        # A stream can be cancelled while waiting behind a phone turn.
        # Wake that ticket now, without revoking the current speaker.
        if run_id in runtime.queue:
            runtime.condition.notify_all()
    try:
        native_control.interrupt_desktop(run_id)
    except Exception:
        # The controller revokes its grant before waiting for the host and
        # records an uncertain stop. Cancelling Pi must still succeed.
        pass


class ChatStreamingResponse(StreamingResponse):
    """Cancel this exact run on transport loss, even inside the first tool.

    A generator blocked in next() cannot see close() until the tool returns.
    Listen while it runs, including on transports that only detect a lost
    client on the next write. The separate interrupt receipt owns history.
    """

    def __init__(self, iterator, inbox, disconnected: Event):
        super().__init__(_closing_stream(iterator), media_type="text/event-stream")
        self.run_id = inbox["run_id"]
        self.inbox_id = inbox["id"]
        self.disconnected = disconnected

    async def _disconnect(self):
        if self.disconnected.is_set():
            return
        self.disconnected.set()
        with CancelScope(shield=True):
            await run_in_threadpool(_stop_desktop, self.run_id)

    async def __call__(self, scope, receive, send):
        completed = False
        try:
            if not runtime.started:
                # No owner or native executor. Preserve the standalone ASGI
                # transport's disconnect and send-error behavior.
                await super().__call__(scope, receive, send)
                completed = True
                return
            send_failed = False
            async with create_task_group() as tasks:
                async def watch():
                    await self.listen_for_disconnect(receive)
                    # HTTP can report disconnect as soon as the final send
                    # returns, before this watcher has observed cancellation.
                    if completed:
                        return
                    await self._disconnect()
                    tasks.cancel_scope.cancel()

                tasks.start_soon(watch)
                try:
                    await self.stream_response(send)
                    completed = not self.disconnected.is_set()
                except OSError:
                    send_failed = True
                    await self._disconnect()
                finally:
                    tasks.cancel_scope.cancel()
            if send_failed:
                raise ClientDisconnect()
        finally:
            with CancelScope(shield=True):
                # The transport also owns failures outside the generator's
                # lifetime, including headers and the last empty frame.
                if not completed:
                    await self._disconnect()
                try:
                    await self.body_iterator.aclose()
                finally:
                    if not completed:
                        await run_in_threadpool(runtime.abandon_local_stream, self.inbox_id, self.run_id)
        if self.background is not None:
            await self.background()


router = APIRouter()


class FaceIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: Face | None = None
    intensity: float = Field(default=0, ge=0, le=1, allow_inf_nan=False)


class PresentationIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    avatarId: PortraitId
    revision: str = Field(min_length=1, max_length=128)
    expressionState: FaceIn = Field(default_factory=FaceIn)


class ChatIn(BaseModel):
    text: str = Field(default="", max_length=65536)
    images: list[str] = Field(default_factory=list, max_length=4)
    firstMeeting: bool = False
    presentation: PresentationIn | None = None
    stageActivity: bool = Field(default=False, strict=True)
    clientId: str | None = Field(default=None, max_length=128)
    leaseId: str | None = Field(default=None, max_length=128)
    messageId: str | None = Field(default=None, max_length=128)


class PlaybackLine(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    eventId: str = Field(min_length=1, max_length=128)
    state: Literal["rendered", "drained"]


class InterruptIn(BaseModel):
    """打断回传：本回合的用户输入 + 用户实际看到的 assistant 文本（可空）。"""

    generation: int | None = Field(default=None, ge=0)
    user: str = ""
    assistant: str = ""
    runId: str | None = None
    messageId: str | None = Field(default=None, min_length=1, max_length=128)
    clientId: str | None = None
    leaseId: str | None = None
    playback: list[PlaybackLine] | None = Field(default=None, max_length=reply_playback.MAX_LINES)

    @field_validator("playback", mode="wrap")
    @classmethod
    def optional_playback(cls, value, validate):
        # A malformed supplement must never reject the stop itself.
        if not isinstance(value, list) or len(value) > reply_playback.MAX_LINES:
            return None
        try:
            return validate(value)
        except ValidationError:
            return None


def _sse(ev: SseEvent) -> str:
    return f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"


@router.post("/api/chat")
def chat(req: ChatIn) -> StreamingResponse:
    return _chat(req)


class ScreenReactionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    generation: int
    clientId: str
    leaseId: str
    messageId: str | None = Field(default=None, max_length=128)
    presentation: PresentationIn | None = None
    stageActivity: bool = Field(default=False, strict=True)


@router.post("/api/chat/screen-reaction")
def screen_reaction(req: ScreenReactionIn) -> StreamingResponse:
    from ..services.computer import computer, ComputerError
    try:
        observation = computer.claim_reaction(req.generation, req.clientId, req.leaseId)
    except (ComputerError, CoordinationError, vision.VisionError) as error:
        raise HTTPException(409, str(error)) from error
    if observation is None:
        return StreamingResponse(iter([_sse({"t":"done", "suppressed":True})]), media_type="text/event-stream")
    return _chat(ChatIn(clientId=req.clientId, leaseId=req.leaseId, messageId=req.messageId, presentation=req.presentation, stageActivity=req.stageActivity), observation=observation)


@router.post("/api/chat/minecraft-decision")
def minecraft_decision(req: ScreenReactionIn) -> StreamingResponse:
    from ..services.minecraft import minecraft, MinecraftError
    try: observation=minecraft.claim_decision(req.generation,req.clientId,req.leaseId)
    except (MinecraftError,CoordinationError,vision.VisionError) as error:raise HTTPException(409,str(error)) from error
    if observation is None:return StreamingResponse(iter([_sse({"t":"done","suppressed":True})]),media_type="text/event-stream")
    return _chat(ChatIn(clientId=req.clientId,leaseId=req.leaseId,messageId=req.messageId,presentation=req.presentation,stageActivity=req.stageActivity),observation=observation)


def _chat(req: ChatIn, observation=None) -> StreamingResponse:
    if observation is None and not req.text.strip() and not req.images:
        raise HTTPException(status_code=400, detail="empty text")
    try:
        runtime.require_meeting(req.clientId, req.leaseId)
    except CoordinationError as error:
        raise HTTPException(409, str(error)) from error
    try:
        if req.images:
            vision.require_enabled()
            vision.validate_ids(req.images, local=True)
    except vision.VisionError as error:
        raise HTTPException(400, str(error)) from error
    inbox = runtime.enqueue(
        "meeting", req.clientId or "local", req.messageId or uuid.uuid4().hex, req.text
    )
    if not inbox["acceptedNew"]:
        raise HTTPException(
            409,
            "This message was already accepted; reload history instead of resending",
        )

    try:
        if observation is None:
            runtime.prepare_local(req.clientId, req.leaseId)
    except CoordinationError as error:
        runtime.inbox_status(inbox["id"], "held_interrupt")
        raise HTTPException(409, str(error)) from error

    disconnected = Event()

    def stream() -> Iterator[str]:
        pin_search = memory.PinSearch() if observation is None else None
        proof = stage_activity.Proof() if req.stageActivity and req.presentation else None
        errored = False
        iterator = None
        presentation_token = None
        generation = None
        generated = False
        validate_event = None

        def still_connected(*, refresh=False):
            if disconnected.is_set():
                raise CoordinationError("Conversation stream closed")
            if validate_event is not None:
                validate_event(refresh=refresh)

        try:
            with runtime.run(inbox["run_id"], client=req.clientId, lease=req.leaseId,
                             cancelled=disconnected.is_set) as (_, admitted_generation):
                if disconnected.is_set():
                    return
                runtime.inbox_status(inbox["id"], "processing")
                observed = None
                if observation is not None:
                    from ..services.computer import computer
                    token = current_run.set(inbox["run_id"])
                    try:
                        if observation.get('kind')=='minecraft':
                            from ..services.minecraft import minecraft
                            validate_event=lambda *,refresh=False:minecraft.validate_decision(observation['generation'],observation['decisionRevision'],refresh=refresh)
                            observed=minecraft.stage_decision(observation['generation'],observation['decisionRevision'])
                        else:observed = computer.stage_reaction(observation["generation"])
                    finally:
                        current_run.reset(token)
                iterator = iter(
                    turn.run_turn(
                        DialogueInput(req.text, req.images or []),
                        req.presentation.model_dump() if req.presentation else None,
                        first_meeting=req.firstMeeting,
                        run_id=inbox["run_id"],
                        expected_generation=admitted_generation,
                        observation=observed,
                        validate_event=still_connected,
                        stage_proof=proof,
                    )
                )
                while True:
                    # ASGI may resume this sync generator in a different context
                    # for each sentence. Bind only while executing one next().
                    token = current_run.set(inbox["run_id"])
                    try:
                        with pin_search.observe() if pin_search else nullcontext():
                            ev = next(iterator)
                    except StopIteration:
                        break
                    finally:
                        current_run.reset(token)
                    if disconnected.is_set():
                        return
                    if observation is not None:
                        token=current_run.set(inbox["run_id"])
                        try:
                            if observation.get('kind')=='minecraft':
                                validate_event(refresh=True)
                            else:
                                from ..services.computer import computer, ComputerError
                                with computer.lock:
                                    computer.gate()
                                    if (computer.generation != observation["generation"] or not computer.observing or not computer.proactive or not computer.reactions):raise ComputerError("computer.revoked")
                        finally:current_run.reset(token)
                    if ev["t"] == "error":
                        errored = True
                    if ev["t"] == "sentence" and ev.get("text"):
                        if pin_search and ev["text"].strip() and pin_search.consume():
                            ev = {**ev, "recalledPin": True}
                        generation = ev["generation"]
                        # A stop can commit after Pi produces a sentence but
                        # before it obtains presentation. Never reopen that turn.
                        with runtime.condition:
                            if disconnected.is_set() or generation != checkpoint.generation():
                                return
                            presentation_token = runtime.present(inbox["run_id"], generation)
                        if presentation_token:
                            ev = {**ev, "presentationToken": presentation_token}
                    yield _sse(ev)
                if disconnected.is_set() or admitted_generation != checkpoint.generation():
                    return
                # A cancelled inner turn can return without one last sentence.
                # Retire its already streamed presentation rather than letting
                # the player finish queued speech under an invalid game claim.
                if validate_event is not None:
                    token=current_run.set(inbox['run_id'])
                    try:validate_event(refresh=True)
                    finally:current_run.reset(token)
                if proof and not errored and presentation_token and (proof.marks or proof.wrote_note):
                    with runtime.condition:
                        item = runtime.presentation_item(presentation_token, "discarded")
                        if (item and item.get("runId") == inbox["run_id"] and item.get("token") == presentation_token
                                and item.get("leaseId") == req.leaseId and runtime.owns_local_run(inbox["run_id"])):
                            item["stageProof"] = proof
                generated = True
        except Exception as e:  # 兜底：agent 未捕获的异常也走 error 事件
            if disconnected.is_set():
                return
            errored = True
            if observation is not None and observation.get('kind')=='minecraft' and getattr(e,'code',None)=='MINECRAFT_DECISION_REVOKED':
                yield _sse({'t':'done','suppressed':True})
            else:yield _sse({"t": "error", "message": str(e), "service": "backend"})
        finally:
            if iterator is not None:
                iterator.close()
            if not disconnected.is_set():
                if errored or not generated:
                    runtime.abandon_local_stream(inbox["id"], inbox["run_id"], failed=errored)
                else:
                    runtime.inbox_status(inbox["id"], "generated")
        if not errored:
            yield _sse({"t": "done", "runId": inbox["run_id"], "generation": generation, **({"presentationToken": presentation_token} if presentation_token else {})})

    return ChatStreamingResponse(stream(), inbox, disconnected)


@router.post("/api/chat/interrupt", status_code=204)
def interrupt(req: InterruptIn) -> Response:
    """打断：作废在途回合的落账，并把 live 尾对修正为用户实际看到的部分。

    幂等且与回合写入无序敏感——无论打断先于/后于回合落账到达，
    最终后端记录 = 前端展示。
    """
    try:
        runtime.require_meeting(req.clientId, req.leaseId)
    except CoordinationError as error:
        raise HTTPException(409, str(error)) from error
    from ..services import delivery_ledger

    # A tool can execute before the first sentence has supplied a run ID.
    # Resolve the player's existing request ID, never the most recent turn.
    def acknowledged(generation):
        return Response(status_code=204, headers={"X-Momo-Generation": str(generation)})

    run_id = req.runId
    if req.messageId and runtime.started:
        matched = delivery_ledger.local_run(req.clientId, req.messageId) if req.clientId else None
        if not matched or (run_id and run_id != matched):
            return acknowledged(checkpoint.generation())
        run_id = matched

    def stale():
        generation = checkpoint.generation()
        if req.generation is not None and req.generation != generation:
            return True
        if not run_id:
            return False  # Opening and legacy requests have no message identity.
        if runtime.started and runtime.active_meeting_id() != req.leaseId:
            return True
        if runtime.active:
            # Pi may still be unwinding after an earlier copy of this stop.
            return not runtime.owns_local_run(run_id, generation=generation)
        if runtime.presentation:
            item = runtime.presentation
            return (item["runId"] != run_id or item.get("kind") == "replay"
                    or item.get("generation") != generation)
        # A request can finish before its HTTP stop receipt arrives.
        return runtime.started and not checkpoint.latest_local_run(run_id)

    if run_id and runtime.can_interrupt_local_reply(run_id):
        with runtime.condition:
            if stale():
                return acknowledged(checkpoint.generation())
        _stop_desktop(run_id)
    with runtime.condition:
        playback = None
        if (req.playback and req.generation is not None and req.runId and req.clientId and req.leaseId
                and runtime.active_meeting_id() == req.leaseId and runtime.owner["clientId"] == req.clientId):
            # Check the originating ticket inside the same transaction as
            # the observed prefix. Optional lookups cannot block stopping.
            playback = reply_playback.Receipt(
                req.clientId, tuple((entry.eventId, entry.state) for entry in req.playback),
            )
        # A disconnect can release the phone before the stop ACK arrives.
        # Reconcile the old prefix without touching the new ticket or generation.
        if (run_id and runtime.started and runtime.activity
                and runtime.activity["source"] != "meeting"
                and runtime.active_meeting_id() == req.leaseId):
            generation = checkpoint.generation()
            if req.generation not in (None, generation) or not checkpoint.settle_disconnected_reply(
                    run_id, req.clientId, req.assistant, playback=playback):
                return acknowledged(generation)
        else:
            if stale():
                return acknowledged(checkpoint.generation())
            # Settle history before another run can enter under the old generation.
            generation = onboarding.interrupt(req.user, req.assistant, req.generation, run_id=run_id, playback=playback)
            runtime.retire_interrupted_reply(run_id)
    if req.assistant:
        memory.schedule_index()
    return acknowledged(generation)


@router.get("/api/chat/voice/{clip_id}")
def voice_clip(clip_id: str):
    from ..services.dialogue_input import voice_wav
    try:
        return Response(voice_wav(clip_id), media_type="audio/wav", headers={"Cache-Control": "no-store"})
    except ValueError:
        raise HTTPException(404, "unavailable") from None
