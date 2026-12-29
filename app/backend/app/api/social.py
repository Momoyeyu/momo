"""Local configuration of registered channels. Native QQ operations remain QQ-only."""
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field, StrictBool, ValidationError, field_validator

from ..contracts import im
from ..core.credentials import CredentialError
from ..services import im_accounts

from ..services.social import social, SocialError, QQAccountChanged, QQRuntimeError
from ..services.coordinator import runtime, CoordinationError

class PrivateRoute(APIRoute):
    def get_route_handler(self):
        handle = super().get_route_handler()

        async def private(request: Request):
            # FastAPI validation details normally include the original request input.
            # Do not echo even malformed credentials (including wrong-endpoint writes).
            try:
                if request.method != "GET" and request.query_params and request.url.path.endswith("/credentials"):
                    raise im_accounts.IMError()
                response = await handle(request)
            except RequestValidationError:
                raise HTTPException(422, {"code": "CONFIG"}, headers={"Cache-Control": "no-store"}) from None
            except im_accounts.IMError as error:
                status = 422 if error.code == "CONFIG" else 409
                raise HTTPException(status, {"code": error.code}, headers={"Cache-Control": "no-store"}) from None
            except (ValidationError, CredentialError, OSError):
                raise HTTPException(409, {"code": "CONFIG"}, headers={"Cache-Control": "no-store"}) from None
            response.headers["Cache-Control"] = "no-store"
            return response

        return private


router = APIRouter(prefix="/api/social/accounts", route_class=PrivateRoute)
Provider = Literal["qq"]


class AccountsOut(BaseModel):
    providers: list[im.IMProvider | dict]
    accounts: list[im.IMAccount | dict]


class RecordsOut(BaseModel):
    records: list[im.IMRecord | dict]


def _bot(provider):
    return im_accounts.selected(im_accounts.providers(), provider)


def _require(body, kind):
    if not isinstance(body, kind):
        raise im_accounts.IMError()
    return body


class PermissionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    receive: bool | None = None
    reply: bool | None = None
    proactive: bool | None = None
    contacts: bool | None = None
    history: bool | None = None
    media: bool | None = None
    friendRequests: bool | None = None
    groups: bool | None = None
    groupProactiveReply: StrictBool | None = None
    groupManagement: bool | None = None


class ContactIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    peerId: str = Field(pattern=r"^[1-9][0-9]{4,11}$", min_length=5, max_length=12)
    label: str = Field(default="", max_length=160)


class ProactivePolicyIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    recipientIds: list[str] | None = Field(default=None, max_length=200)
    maxPerHour: int | None = Field(default=None, ge=1, le=60, strict=True)
    minIntervalSeconds: int | None = Field(default=None, ge=0, le=86400, strict=True)
    quietStart: int | None = Field(default=None, ge=0, le=23, strict=True)
    quietEnd: int | None = Field(default=None, ge=0, le=23, strict=True)

    @field_validator("recipientIds")
    @classmethod
    def valid_recipients(cls, values):
        import re
        if values is not None and any(not re.fullmatch(r"[1-9][0-9]{4,11}", value) for value in values):
            raise ValueError("Invalid QQ number")
        return values


class AccountIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool | None = None
    accountId: str | None = Field(default=None, max_length=160)
    expectedSelfId: str | None = Field(default=None, max_length=160)
    permissions: PermissionIn | None = None
    ownerOnly: StrictBool | None = None
    allowlistEnabled: StrictBool | None = None
    allowlist: list[ContactIn] | None = Field(default=None, max_length=200)
    groupAllowlist: list[ContactIn] | None = Field(default=None, max_length=200)
    proactivePolicy: ProactivePolicyIn | None = None


class ConnectIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    transport: Literal["managed"] | None = None


class NamesIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    selfId: str = Field(pattern=r"^[1-9][0-9]{0,19}$")
    peerIds: list[str] = Field(max_length=100)
    ownerPreview: StrictBool = False

    @field_validator("peerIds")
    @classmethod
    def valid_peer_ids(cls, values):
        import re
        if any(not re.fullmatch(r"(?:group:)?[1-9][0-9]{0,19}", peer) for peer in values):
            raise ValueError("Invalid QQ identifier")
        return values


class OwnerAccountIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    peerId: str | None = Field(pattern=r"^[1-9][0-9]{4,11}$")
    accountId: str = Field(min_length=1, max_length=160)
    expectedSelfId: str = Field(max_length=160)
    policyRevision: int = Field(ge=0, strict=True)


class ReconcileIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    commandId: str = Field(min_length=1, max_length=160)
    outcome: Literal["completed", "failed", "closed_unknown"]


class RetiredWaitIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    commandId: str = Field(min_length=1, max_length=160)
    executorStopped: StrictBool

    @field_validator("executorStopped")
    @classmethod
    def require_stop_confirmation(cls, value):
        if value is not True:
            raise ValueError("Confirm the retired executor was stopped first")
        return value


class RuntimeActionIn(BaseModel):
    """Actions accept no executable, path, identity, or transport input."""
    model_config = ConfigDict(extra="forbid")


class RuntimeQROut(BaseModel):
    dataUrl: str = Field(max_length=384 * 1024)
    expiresAt: int


class RuntimeStatusOut(BaseModel):
    provider: Literal["qq"]
    status: Literal["idle", "preparing", "connecting", "qr_pending", "awaiting_confirmation", "verifying",
                    "expired", "connected", "identity_mismatch", "cancelled", "stopping", "stopped",
                    "disconnected", "error"]
    running: bool
    connected: bool
    actualSelfId: str | None
    attemptId: str | None
    error: str | None
    executorQuiescent: bool
    qr: RuntimeQROut | None = None


def call(operation):
    try:
        return operation()
    except SocialError as error:
        raise HTTPException(400, str(error)) from error
    except CoordinationError as error:
        raise HTTPException(409, str(error)) from error


@router.get("", response_model=AccountsOut, response_model_exclude_unset=True)
def accounts():
    result = call(social.list_accounts)
    bots = im_accounts.accounts.listing()
    return {key: result[key] + bots[key] for key in ("providers", "accounts")}


@router.post("/{provider}/credentials", response_model=im.IMAccount, response_model_exclude_none=True)
def credentials(provider: str, body: im.IMCredentials | im.IMClear):
    return runtime.im.credentials(_bot(provider), body)


@router.get("/retired/records")
def retired_records():
    return call(runtime.retired_operations)


@router.post("/retired/end-wait")
def end_retired_wait(body: RetiredWaitIn):
    def apply():
        try:
            attention = runtime.end_retired_wait(body.commandId, executor_stopped=body.executorStopped)
        except ValueError as error:
            raise SocialError(str(error)) from error
        return {"ok": True, "records": runtime.retired_operations()["records"], "attention": attention}
    return call(apply)


@router.put("/{provider}")
def save(provider: str, body: AccountIn | im.IMConfigure):
    if provider != "qq":
        return runtime.im.change(_bot(provider), _require(body, im.IMConfigure))
    _require(body, AccountIn)
    return call(lambda: social.put(provider, body.model_dump(exclude_none=True)))


@router.post("/{provider}/connect")
def connect(provider: str, request: Request, body: ConnectIn | im.IMSelection | None = None):
    if provider != "qq":
        if request.query_params:
            raise im_accounts.IMError()
        return runtime.im.change(_bot(provider), _require(body, im.IMSelection), enable=True)
    if body is not None:
        _require(body, ConnectIn)
    if request.query_params:
        raise HTTPException(400, "QQ connection actions do not accept query parameters")
    return call(lambda: social.connect(provider, transport=body.transport if body else None))


@router.post("/{provider}/disconnect")
def disconnect(provider: str, body: im.IMSelection | None = None):
    if provider != "qq":
        return runtime.im.change(_bot(provider), _require(body, im.IMSelection), enable=False)
    if body is not None:
        raise im_accounts.IMError()
    return call(lambda: social.disconnect(provider))


@router.post("/{provider}/resume")
def resume(provider: Provider):
    return call(lambda: social.resume(provider))


def runtime_call(request, response, action):
    # QR data is an ephemeral account credential and belongs only to the
    # normally authenticated local-user API, never public account/state output.
    headers = {"Cache-Control": "no-store"}
    response.headers.update(headers)
    if request.query_params:
        raise HTTPException(400, "QQ login actions do not accept query parameters", headers=headers)
    try:
        return social.managed_qq_runtime(action)
    except QQRuntimeError as error:
        raise HTTPException(409, {"code": error.code, "message": str(error)}, headers=headers) from None
    except SocialError:
        raise HTTPException(409, {"code": "RUNTIME_UNAVAILABLE", "message": "Managed QQ runtime is unavailable"}, headers=headers) from None


@router.get("/{provider}/runtime", response_model=RuntimeStatusOut)
def managed_runtime_status(provider: Provider, request: Request, response: Response):
    return runtime_call(request, response, "status")


@router.post("/{provider}/runtime/begin", response_model=RuntimeStatusOut)
def begin_runtime_login(provider: Provider, request: Request, response: Response, body: RuntimeActionIn | None = None):
    return runtime_call(request, response, "begin")


@router.post("/{provider}/runtime/refresh", response_model=RuntimeStatusOut)
def refresh_runtime_login(provider: Provider, request: Request, response: Response, body: RuntimeActionIn | None = None):
    return runtime_call(request, response, "refresh")


@router.post("/{provider}/runtime/cancel", response_model=RuntimeStatusOut)
def cancel_runtime_login(provider: Provider, request: Request, response: Response, body: RuntimeActionIn | None = None):
    return runtime_call(request, response, "cancel")


@router.post("/{provider}/runtime/stop", response_model=RuntimeStatusOut)
def stop_runtime(provider: Provider, request: Request, response: Response, body: RuntimeActionIn | None = None):
    return runtime_call(request, response, "stop")


@router.post("/{provider}/runtime/forget", response_model=RuntimeStatusOut)
def forget_runtime_session(provider: Provider, request: Request, response: Response, body: RuntimeActionIn | None = None):
    return runtime_call(request, response, "forget")


@router.post("/{provider}/names")
def account_names(provider: Provider, body: NamesIn, response: Response):
    from ..services.qq_names import cache
    response.headers["Cache-Control"] = "no-store"
    account = social.get(provider)
    if account["expectedSelfId"] != body.selfId or account.get("actualSelfId") not in {None, body.selfId}:
        raise HTTPException(409, "QQ account changed")
    if body.ownerPreview:
        import re
        if (len(body.peerIds) != 1 or not re.fullmatch(r"[1-9][0-9]{4,11}", body.peerIds[0])
                or body.peerIds[0] == body.selfId or account.get("status") != "connected"
                or account.get("actualSelfId") != body.selfId or not account.get("enabled")):
            raise HTTPException(400, "A single friend and a live QQ account are required")
    nickname, profiles = cache.resolve(account, body.peerIds, settings=True, owner_preview=body.ownerPreview)
    return {"selfId": body.selfId, **({"selfNickname": nickname} if nickname else {}),
            "conversations": [{"peerId": peer, **profile} for peer, profile in profiles.items()]}


@router.put("/{provider}/owner")
def save_owner(provider: Provider, body: OwnerAccountIn, response: Response):
    response.headers["Cache-Control"] = "no-store"
    try:
        return social.set_owner(provider, body.peerId, account_id=body.accountId,
                                expected_self_id=body.expectedSelfId, policy_revision=body.policyRevision)
    except QQAccountChanged as error:
        raise HTTPException(409, str(error)) from error
    except SocialError as error:
        raise HTTPException(422, str(error)) from error


@router.get("/{provider}/records", response_model=RecordsOut, response_model_exclude_unset=True)
def records(provider: str, accountId: str | None = None):
    if provider != "qq":
        if not accountId:
            raise im_accounts.IMError()
        return runtime.im.records(_bot(provider), accountId)
    return call(lambda: social.records(provider))


@router.post("/{provider}/reconcile")
def reconcile(provider: str, body: ReconcileIn | im.IMReconcile):
    if provider != "qq":
        return runtime.im.reconcile(_bot(provider), _require(body, im.IMReconcile))
    _require(body, ReconcileIn)

    def apply():
        record = next((r for r in social.records(provider)["records"] if r["commandId"] == body.commandId), None)
        if not record or record["status"] != "unknown":
            raise SocialError("No matching unknown operation belongs to this account")
        if body.outcome == "closed_unknown":
            if record.get("executorQuiescent") is not True:
                raise CoordinationError("The account executor must be stopped before ending the wait")
        runtime.reconcile_command(body.commandId, body.outcome)
        attention = runtime.recover_attention()
        return {"ok": True, "records": social.records(provider)["records"], "attention": attention}
    return call(apply)
