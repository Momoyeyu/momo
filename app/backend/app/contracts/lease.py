"""The desktop bridge and Web accept the same meeting capability."""

from pydantic import BaseModel, Field


class LeaseIn(BaseModel):
    clientId: str = Field(min_length=8, max_length=128)
    leaseId: str | None = Field(default=None, max_length=128)
    restore: bool = False
