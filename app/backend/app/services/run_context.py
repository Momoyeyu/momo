"""Run identity shared by an admitted turn and its scoped tool callbacks."""

from contextlib import contextmanager
from contextvars import ContextVar


class CoordinationError(RuntimeError):
    pass


current_run: ContextVar[str] = ContextVar("coordinator_run", default="")


_audience = ContextVar("transcript_audience", default="owner")
_excluded_run = ContextVar("transcript_excluded_run", default="")


@contextmanager
def audience_scope(audience="owner", *, exclude_run=None):
    token = _audience.set(str(audience or "owner"))
    excluded = _excluded_run.set(str(exclude_run or ""))
    try:
        yield
    finally:
        _audience.reset(token)
        _excluded_run.reset(excluded)


def audience():
    return _audience.get()
