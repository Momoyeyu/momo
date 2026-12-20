"""Deduplicate display acknowledgements within one active lease.

A retry reads the original outcome. It never advances a second presentation,
writes the same memory twice, or retains the text of a past conversation.
"""
from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256

from .run_context import CoordinationError


@dataclass(frozen=True, slots=True)
class Receipt:
    client: str
    lease: str | None
    run: str
    generation: int
    token: str
    outcome: str
    text_digest: bytes

    @classmethod
    def from_request(cls, body):
        return cls(body.clientId, body.leaseId, body.runId, body.generation,
                   body.token, body.outcome, sha256(body.text.encode("utf-8")).digest())


class PresentationReceipts:
    """Owned by the meeting coordinator. Call under its condition lock."""
    def __init__(self):
        self._recent: dict[str, tuple[Receipt, tuple[str, ...]]] = {}

    def clear(self):
        self._recent.clear()

    def lookup(self, request_id: str, receipt: Receipt) -> tuple[str, ...] | None:
        saved = self._recent.get(request_id)
        if saved is None:
            return None
        original, marks = saved
        if original != receipt:
            raise CoordinationError("Presentation request identity was reused")
        return marks

    def remember(self, request_id: str, receipt: Receipt, marks: list[str]):
        self._recent[request_id] = (receipt, tuple(marks))
        if len(self._recent) > 64:
            self._recent.pop(next(iter(self._recent)))
