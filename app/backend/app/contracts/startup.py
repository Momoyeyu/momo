"""Requests shared by the desktop startup path and HTTP handlers."""

from typing import Literal

from pydantic import BaseModel, Field


class LeaseIn(BaseModel):
    clientId: str = Field(min_length=8, max_length=128)
    leaseId: str | None = Field(default=None, max_length=128)
    restore: bool = False


class Consent(BaseModel):
    granted: bool
    plugin: Literal['computer', 'browser'] = 'computer'
