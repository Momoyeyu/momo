"""A registered activity owns its state and its shutdown procedure.

A controller that has never been constructed cannot hold an activity. Tests and
the application use the same ordering when revoking overlapping permissions.
"""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal

Activity = Literal["native", "computer", "minecraft", "browser"]


@dataclass(frozen=True)
class Controller:
    busy: Callable[[], bool]
    stop: Callable[[str], None]
    revoke: Callable[[str], None] | None = None
    reload: Callable[[], None] | None = None
    scope: Callable[[], str] | None = None
    window_only: Callable[[], bool] | None = None
    visit_changed: Callable[[object], None] | None = None
    withdraw_for_focus: Callable[[], Callable[[], None] | None] | None = None
    interrupt_desktop: Callable[[str], None] | None = None


_controllers: dict[Activity, Controller] = {}


def register(name: Activity, controller: Controller) -> None:
    if name in _controllers:
        raise ValueError(f"Duplicate activity registration: {name}")
    _controllers[name] = controller


def occupied(*names: Activity) -> bool:
    return any(name in _controllers and _controllers[name].busy() for name in names)


def game_window_active() -> bool:
    """A limited window grant excludes full desktop and browsing until stopped."""
    native = _controllers.get("native")
    return bool(native and native.window_only and native.window_only())


def desktop_visit_changed(visit: object) -> None:
    """Notify outside the coordinator lock. A late event may carry a retired visit."""
    native = _controllers.get("native")
    if native and native.visit_changed:
        native.visit_changed(visit)


def withdraw_desktop_for_focus() -> Callable[[], None] | None:
    """Invalidate the visit now. Run the returned native cleanup after unlocking."""
    controller = _controllers.get("computer")
    if controller and controller.withdraw_for_focus:
        return controller.withdraw_for_focus()
    return None


def interrupt_desktop(run_id: str) -> None:
    """Hand off exactly the retired local turn, even before its first input."""
    native = _controllers.get("native")
    if native and native.interrupt_desktop:
        native.interrupt_desktop(run_id)


def disable(name: Activity) -> None:
    native = _controllers.get("native")
    if native and native.scope and native.scope() == name:
        native.stop("disabled")
    if controller := _controllers.get(name):
        controller.stop("disabled")


def stop_game(reason: str) -> None:
    if occupied("minecraft"):
        _controllers["minecraft"].stop(reason)


def revoke(reason: str, *, native: bool) -> None:
    for name in ("native", "computer", "minecraft", "browser"):
        if name == "native" and not native:
            continue
        if controller := _controllers.get(name):
            (controller.revoke or controller.stop)(reason)


def reload_preferences() -> None:
    for controller in _controllers.values():
        if controller.reload:
            controller.reload()
