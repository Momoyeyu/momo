"""IM v1. Closed data shapes for a local settings client and the private host port."""
from __future__ import annotations

from typing import Annotated, Literal, Self

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, SecretStr, model_validator

VERSION = 1


def _identifier(value: str) -> str:
    if value.strip() != value or len(value.encode("utf-16-le")) > 400:
        raise ValueError("Invalid identifier")
    return value


Identifier = Annotated[str, Field(min_length=1, max_length=200, pattern=r"^[^\x00-\x1f\x7f]+$"),
                       AfterValidator(_identifier)]
Revision = Annotated[int, Field(ge=0, le=2**53 - 1)]
Status = Literal["disconnected", "connecting", "connected", "paused", "identity_mismatch", "attention_required"]
ErrorCode = Literal["CONFIG", "AUTH_FAILED", "IDENTITY_MISMATCH", "PERMISSION_DENIED", "CONNECTION_FAILED",
                    "RATE_LIMITED", "UNSUPPORTED", "NOT_SENT", "CANCELLED", "OUTCOME_UNKNOWN",
                    "INBOX_CAPACITY", "ACK_TIMEOUT", "STALE_CONFIG"]
DeliveryStatus = Literal["pending", "accepted", "failed", "unknown", "cancelled", "unsupported", "closed_unknown"]


class _Closed(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class IMSelection(_Closed):
    accountId: Identifier
    policyRevision: Revision


class IMCredentials(_Closed):
    """An absent accountId starts a new registration. Replacement requires a matching revision."""
    accountId: Identifier | None = None
    policyRevision: Revision
    appId: Identifier | None = None
    tenantId: Identifier | None = None
    selfId: Identifier | None = None
    appSecret: SecretStr | None = Field(default=None, min_length=1, max_length=4096, exclude=True, repr=False)


class IMClear(IMSelection):
    clear: Literal[True]

    @model_validator(mode="before")
    @classmethod
    def explicit_confirmation(cls, data):
        if not isinstance(data, dict) or data.get("clear") is not True:
            raise ValueError("Explicit confirmation required")
        return data


class IMGroup(_Closed):
    peerId: Identifier
    memberIds: list[Identifier] = Field(min_length=1, max_length=200)
    label: str = Field(default="", max_length=80, pattern=r"^[^\x00-\x1f\x7f]*$")

    @model_validator(mode="after")
    def unique_members(self) -> Self:
        if len(set(self.memberIds)) != len(self.memberIds):
            raise ValueError("Duplicate group member")
        return self


class IMPermissions(_Closed):
    groups: bool


class IMConfigure(IMSelection):
    ownerPeerId: Identifier | None = None
    permissions: IMPermissions | None = None
    groupAllowlist: list[IMGroup] | None = Field(default=None, max_length=100)

    @model_validator(mode="after")
    def unique_groups(self) -> Self:
        groups = self.groupAllowlist or []
        if len({g.peerId for g in groups}) != len(groups) or sum(len(g.memberIds) for g in groups) > 1000:
            raise ValueError("Invalid group list")
        for field in ("permissions", "groupAllowlist"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError("Use false or an empty list to revoke a grant")
        return self


class IMReconcile(IMSelection):
    commandId: Identifier
    outcome: Literal["closed_unknown"]


class IMProvider(_Closed):
    version: Literal[1]
    id: Identifier
    name: Identifier
    modId: Identifier
    pluginId: Identifier
    kind: Literal["bot"]
    auth: Literal["appSecret", "none"]
    fields: list[Literal["appId", "tenantId", "selfId", "ownerPeerId"]]
    capabilities: dict[str, bool]


class IMGrants(IMPermissions):
    receive: bool
    reply: bool


class IMAccount(IMSelection):
    slotNumber: int | None = Field(default=None, ge=1, le=64)
    accountLabel: str | None = None
    id: Identifier
    provider: Identifier
    name: Identifier
    enabled: bool
    configured: bool
    hasCredential: bool
    status: Status
    code: ErrorCode | None = None
    appIdHint: str | None = None
    tenantIdHint: str | None = None
    selfIdHint: str | None = None
    ownerPeerIdHint: str | None = None
    permissions: IMGrants
    groupAllowlist: list[IMGroup]


class IMRecord(_Closed):
    commandId: Identifier
    accountId: Identifier
    status: DeliveryStatus
    action: Literal["reply"]
    at: str
    code: ErrorCode | None = None
    executorQuiescent: bool


class IMBinding(IMSelection):
    source: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,39}$")
    pluginId: str = Field(pattern=r"^[a-z][a-z0-9_-]{0,63}$")
    appId: Identifier
    tenantId: Identifier
    selfId: Identifier
    channelId: Identifier


class IMRoute(IMBinding):
    senderId: Identifier
    conversationKind: Literal["private", "group"]
    peerId: Identifier
    threadId: Identifier | None = None
    externalMessageId: Identifier
    directMention: bool


class IMIncoming(IMRoute):
    senderType: Literal["user", "bot"]
    senderName: Identifier | None = None
    peerName: Identifier | None = None
    replyMessageId: Identifier | None = None
    contentType: str = Field(pattern=r"^[a-zA-Z0-9_.-]{1,64}$")
    text: str = Field(max_length=16000)

    @model_validator(mode="after")
    def check_text(self) -> Self:
        if self.contentType == "text":
            if not self.text.strip() or len(self.text.encode("utf-16-le")) > 32000:
                raise ValueError("Invalid text")
        elif self.text:
            raise ValueError("Unsupported content cannot include a substitute transcript")
        return self

    def binding(self) -> dict:
        return self.model_dump(include=set(IMBinding.model_fields))

    def route(self) -> dict:
        return self.model_dump(include=set(IMRoute.model_fields), exclude_none=True)


class IMReply(_Closed):
    route: IMRoute
    deliveryId: Identifier
    text: str = Field(min_length=1, max_length=16000)


class IMReceipt(_Closed):
    status: Literal["accepted", "failed", "unknown", "unsupported", "cancelled"]
    externalMessageId: Identifier | None = None
    code: ErrorCode | None = None

    @model_validator(mode="after")
    def evidence(self) -> Self:
        if self.status == "accepted":
            if self.externalMessageId is None or self.code is not None:
                raise ValueError("Platform acceptance needs a message id")
        elif self.code is None or self.externalMessageId is not None:
            raise ValueError("Invalid outcome")
        return self
