"""Stop active capture and control on local policy changes, on either transport."""

from __future__ import annotations

from typing import TYPE_CHECKING

from .app_permissions import permissions, require_local_renderer
from .computer import computer
from .native_control import native_control

if TYPE_CHECKING:
    from ..contracts.startup import Consent


def invalidate_activity(changed):
    if changed:
        computer.stop('permission-changed')
        try:
            native_control.stop('permission-changed')
        except Exception:
            return {**permissions.status(), 'stopUnconfirmed': True}
    return permissions.status()


def update_consent(body: Consent, origin: str | None, credential: str | None):
    require_local_renderer(origin, credential)
    if body.plugin == 'computer' and not body.granted:
        computer.revoke_pet_observation()
    changed = permissions.consent(body.granted, body.plugin)
    return invalidate_activity(changed or (not body.granted and native_control.stop_unconfirmed))
