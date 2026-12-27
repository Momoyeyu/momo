"""Ephemeral selected-source observations; reasoning stays in Python's attention lane."""
from dataclasses import dataclass, replace
from functools import partial
import base64
import hashlib
import io
import json
import threading
import time

from . import activity_lifecycle
from ..core import state, db, runtime_link
from . import vision
from .app_permissions import (
    DesktopPermissionError, SystemPermissionRequired, native_desktop, permissions,
    read_system_permissions, require_system_permissions,
)
from .coordinator import CoordinationError, runtime

class ComputerError(ValueError):
    pass

@dataclass(frozen=True)
class DesktopVisit:
    lease: str
    epoch: int
    revision: int
    mode: str
    observation: bool
    live_window: bool = False
    action_speed: str = 'balanced'

    def watch(self, active):
        # Only the desktop core consumes this event. It cannot grant a visit.
        runtime_link.publish('desktop.watch', {
            'leaseId': self.lease, 'revision': self.revision, 'active': active,
        })


class Computer:
    def __init__(self):
        self.lock = threading.RLock()
        self.generation = 0
        self.observing = False
        self.frame = None
        self.frame_policy_version = None
        self.input_revision = 0
        self.source = ''
        self.shared_source = False
        self.reason = 'stopped'
        self.proactive = self.reactions = False
        self.frames = 0
        self.last = 0
        self.digest = ''
        self.signature = None
        self.reacted_signature = None
        self.last_reaction = 0
        self.analyses = 0
        self.expiry = None
        self.desktop_allowed = True
        self.desktop_error = ''
        self.capture_lock = threading.Lock()
        self.visit: DesktopVisit | None = None
        # The command watermark advances for preferences too. The visit's
        # revision always identifies the original, independently granted visit.
        self._presence_revision = 0

    def set_presence(self, client, lease, mode, revision, observation,
                     live_window=None, action_speed=None, visit_revision=None):
        revoking = False
        interrupted = None
        updating = visit_revision is not None or live_window is not None or action_speed is not None
        with runtime.condition:
            if lease != runtime.active_meeting_id():
                raise CoordinationError('Desktop observation requires the active meeting')
            runtime.require_meeting(client, lease)
            with self.lock:
                old = self.visit
                same = old is not None and (old.lease, old.epoch) == (lease, runtime.epoch)
                if type(revision) is not int or not 0 < revision < 2**53:
                    raise ComputerError('computer.revoked')
                if updating and (
                    not same or not old.observation or old.mode != 'pet' or mode != 'pet'
                    or observation is not True or runtime.focus
                    or type(visit_revision) is not int or visit_revision != old.revision
                    or revision <= visit_revision
                    or (live_window is None and action_speed is None)
                    or (live_window is not None and type(live_window) is not bool)
                    or action_speed not in (None, 'deliberate', 'balanced', 'fast')
                ):
                    # A preference can amend an existing grant only. Do not
                    # advance the watermark for a retired or unrelated visit.
                    raise ComputerError('computer.revoked')
                # Focus wins even over the first grant. Record the denial at
                # this revision so replaying it after focus cannot grant sight.
                observing = mode == 'pet' and observation is True and not runtime.focus
                # A higher preference sequence can't overrule a withdrawal of
                # its own grant. It also can't block the next explicit grant.
                withdraw = same and not observing and revision > old.revision
                if not same or revision > self._presence_revision or withdraw:
                    self._presence_revision = revision
                    if updating:
                        successor = replace(old,
                            live_window=old.live_window if live_window is None else live_window,
                            action_speed=old.action_speed if action_speed is None else action_speed)
                        # A changed reader or input speed needs a new window
                        # binding, never a new grant or Escape gesture.
                        if successor != old:
                            self.visit = successor
                    else:
                        self.visit = DesktopVisit(lease, runtime.epoch, revision, mode, observing)
                        if old and old.observation:
                            old.watch(False)
                            if same and not observing:
                                interrupted = runtime.active
                        if observing:
                            self.visit.watch(True)
                    if self.visit is not old and (mode == 'pet' or (old and old.mode == 'pet')):
                        self.stop('desktop-mode')
                        revoking = True
                accepted = self.visit
                watermark = self._presence_revision
        # Do not call a child executor under the camera or coordinator lock.
        # Game-window grants have their own lifetime and must survive pet mode.
        if revoking:
            self._retire_visit(accepted, interrupted)
            if accepted.observation:
                # Native retirement may have overlapped a focus change or a
                # new meeting. Never acknowledge the retired grant as current.
                with runtime.condition, self.lock:
                    if (self.visit is not accepted or runtime.focus or runtime.epoch != accepted.epoch
                            or runtime.active_meeting_id() != lease):
                        raise ComputerError('computer.revoked')
        return {'mode': accepted.mode, 'observation': accepted.observation, 'revision': watermark,
                **({'visitRevision': accepted.revision} if updating else {}),
                **({'liveWindow': True} if accepted.live_window else {}),
                **({'actionSpeed': accepted.action_speed} if accepted.action_speed != 'balanced' else {})}

    @staticmethod
    def _retire_visit(accepted, interrupted):
        # A pending model response can precede selection of its first window.
        # Even after a rapid return to normal chat, that run must not acquire
        # fresh input. The native controller rechecks local ownership itself.
        try:
            if interrupted:
                activity_lifecycle.interrupt_desktop(interrupted)
        finally:
            activity_lifecycle.desktop_visit_changed(accepted)

    def pet_visit(self):
        lease = runtime.active_meeting_id()
        with self.lock:
            visit = self.visit
            if visit and visit.mode == 'pet' and visit.lease == lease and visit.epoch == runtime.epoch:
                return visit
        return None

    def revoke_pet_observation(self):
        with self.lock:
            if self.visit and self.visit.observation:
                self.visit = replace(self.visit, observation=False, live_window=False, action_speed='balanced')
                self.visit.watch(False)

    def withdraw_for_focus(self):
        """Invalidate inside the attention transition, stop native work outside it."""
        with self.lock:
            if not self.visit or not self.visit.observation:
                return None
            self.revoke_pet_observation()
            return partial(self._retire_visit, self.visit, runtime.active)

    def revoke(self, reason):
        with self.lock:
            self.revoke_pet_observation()
            self.stop(reason)

    def hand_back(self, lease, revision):
        """Stop this visit even when the renderer is waiting for a tool or suspended."""
        with runtime.condition, self.lock:
            visit = self.visit
            if (not visit or not visit.observation or type(revision) is not int
                    or (visit.lease, visit.revision, visit.epoch) != (lease, revision, runtime.epoch)
                    or lease != runtime.active_meeting_id()):
                return
            # Invalidate pixels before releasing either lock. Replaying the
            # old allow request at this same revision cannot re-arm access.
            self.revoke('desktop-handoff')
            denied, interrupted = self.visit, runtime.active
        self._retire_visit(denied, interrupted)

    def observe_pet(self, visit, run_id):
        """Capture one frame for this tool call. A visit alone never starts a capture loop."""
        from . import observation
        cfg = state.load()['settings']['llm']
        policy_version, blocked = permissions.screen_filter()

        def validate():
            if (self.pet_visit() != visit or not visit.observation or activity_lifecycle.occupied("minecraft")
                    or activity_lifecycle.game_window_active()):
                raise ComputerError('computer.revoked')
            if observation.require_local(runtime) != run_id:
                raise ComputerError('computer.revoked')
            permissions.screen_filter(version=policy_version)
            current = state.load()['settings']['llm']
            if vision.fingerprint(current) != vision.fingerprint(cfg):
                raise ComputerError('vision.changed')
            vision.require_enabled(current)

        def preflight():
            require_system_permissions('observe', read_system_permissions(runtime.host))

        guard = observation.CaptureGuard(validate, preflight)
        with self.capture_lock:
            guard(publish=True)
            result = runtime.host.request('native.screen', {'permit': runtime.host.permit(run_id), 'blocked': blocked})
            dimensions = observation.stage(run_id, base64.b64decode(result['data'], validate=True), guard)
            return {**dimensions, 'source':'Desktop', 'observedAt':time.time(), 'pixelsFollow':True}

    def reload_preferences(self):
        """Only preferences cross boot/restore; never retain pixels or a running observation."""
        with self.lock:
            try:
                data = json.loads(db.meta_get('computer_preferences', '{}'))
            except (ValueError, TypeError):
                data = {}
            if not isinstance(data, dict): data = {}
            self.proactive = data.get('proactive') is True
            self.reactions = data.get('reactions') is True
            self.desktop_allowed = data.get('desktopAllowed') is not False
            self.desktop_error = ''
            self.stop('preferences_reloaded')

    def _persist_preferences(self):
        with db.tx() as connection:
            connection.execute("INSERT OR REPLACE INTO meta(key,value) VALUES('computer_preferences',?)",
                (json.dumps(dict(proactive=self.proactive, reactions=self.reactions, desktopAllowed=self.desktop_allowed)),))

    def configure(self, proactive, reactions):
        with self.lock:
            self.proactive, self.reactions = proactive, reactions
            self._persist_preferences()
            return self.snapshot()

    def stop(self, reason='stopped'):
        with self.lock:
            if self.expiry:
                self.expiry.cancel()
                self.expiry = None
            self.generation += 1
            self.observing = False
            self.frame = None
            self.reason = reason
            return self.snapshot(check=False)

    def gate(self):
        from .activities import require_enabled
        try: require_enabled('computer')
        except ValueError as error: raise ComputerError(str(error)) from None
        if activity_lifecycle.occupied("minecraft") or activity_lifecycle.game_window_active():
            raise ComputerError('computer.attention')
        cfg = state.load()['settings']['llm']
        if (not runtime.started or runtime.mode != 'meeting' or runtime.focus
                or runtime.restoring):
            self.stop('attention')
            raise ComputerError('computer.attention')
        if self.observing and (runtime.epoch != self.epoch or vision.fingerprint(cfg) != self.fingerprint):
            self.stop('revoked')
            raise ComputerError('computer.revoked')
        try: vision.require_enabled(cfg)
        except vision.VisionError:
            self.stop("vision")
            raise
        return cfg

    def snapshot(self, check=True):
        with self.lock:
            if check and self.observing:
                try: self.gate()
                except (ComputerError, vision.VisionError): self.stop('revoked')
            if self.frame and time.monotonic()-self.last > 15: self.frame = None
            return dict(observing=self.observing,generation=self.generation,source=self.source,
                        proactive=self.proactive,reactions=self.reactions,frames=self.frames,
                        reason=self.reason,executionAvailable=False,proactiveAvailable=True,
                        observationAvailable=self.frame is not None,desktopAllowed=self.desktop_allowed,
                        desktopAccessGranted=permissions.granted() if native_desktop() else None,desktopError=self.desktop_error)

    def start(self, source, proactive=False, reactions=False, *, shared=True):
        with self.lock:
            if shared and native_desktop():
                self.check_shared_capture()
            self.stop()
            cfg = self.gate()
            runtime.host.request('computer.start', {'source':source})
            self.epoch = runtime.epoch
            self.fingerprint = vision.fingerprint(cfg)
            self.source, self.proactive, self.reactions = source, proactive, reactions
            self._persist_preferences()
            self.shared_source = shared
            self.frames, self.last, self.digest = 0, 0, ''
            self.signature = self.reacted_signature = None
            self.last_reaction = self.analyses = 0
            self.started_at = time.monotonic()
            self.observing, self.reason = True, ''
            return self.snapshot()

    @staticmethod
    def check_shared_capture():
        try:
            _, blocked = permissions.before_action()
        except DesktopPermissionError as error:
            raise ComputerError(str(error)) from None
        if blocked:
            raise ComputerError('Use desktop observation to apply the application blocklist')

    def invalidate_after_input(self):
        """Discard pre-input pixels without resetting the capture rate or observation grant."""
        with self.lock:
            self.input_revision += 1
            self.frame = None

    def desktop_frame(self):
        """Read the visible display through the current desktop policy."""
        native = native_desktop()
        with self.lock:
            entry = self.visit
        with self.capture_lock:
            visit = self.pet_visit() if native else None
            with self.lock:
                if native and self.visit != entry:
                    raise ComputerError('computer.revoked')
                if visit and not visit.observation:
                    raise ComputerError('computer.paused')
                self.gate()
                if not native_desktop() and not self.desktop_allowed: raise ComputerError('computer.paused')
                if self.observing and self.shared_source and not native_desktop():
                    if self.frame and time.monotonic()-self.last < 15:
                        return self.snapshot()
                    raise ComputerError('computer.observationExpired')
                try:
                    policy_version, blocked = permissions.before_action()
                except DesktopPermissionError as error:
                    raise ComputerError(str(error)) from None
                if not self.observing:
                    if native_desktop():
                        try:
                            require_system_permissions('observe', read_system_permissions(runtime.host))
                        except SystemPermissionRequired:
                            self.desktop_error = 'screen-permission'
                            raise
                        permissions.before_action(version=policy_version)
                    self.start('Desktop',self.proactive,self.reactions,shared=False)
                generation = self.generation
                if self.shared_source:
                    if not blocked and self.frame and time.monotonic()-self.last < 15: return self.snapshot()
                    raise ComputerError('computer.observationExpired')
                # During the normal throttle period a retired frame is unavailable.
                # Do not take another screenshot only to reject it in capture().
                if self.last and time.monotonic()-self.last < 2 and (
                        not self.frame or self.frame_policy_version == policy_version):
                    return self.snapshot()
                input_revision = self.input_revision
            try:
                result = runtime.host.request('native.screen',{'permit':runtime.host.permit('desktop-observe'),'blocked':blocked})
                raw = base64.b64decode(result['data'],validate=True)
                with self.lock:
                    self.gate()
                    if (generation != self.generation or (native and self.visit != entry)
                            or (not native and not self.desktop_allowed)):
                        raise ComputerError('computer.revoked')
                    if input_revision != self.input_revision:
                        # This capture consumed the interval, but it began before
                        # the input settled. Never extend a newer frame's lifetime.
                        if self.frame is None:
                            self.last = time.monotonic()
                        return self.snapshot()
                    self.capture(raw,generation,continuous=True,policy_version=policy_version)
                    self.desktop_error = ''
                    return self.snapshot()
            except Exception as error:
                with self.lock:
                    if generation == self.generation:
                        self.desktop_error = 'screen-permission' if str(error)=='SCREEN_PERMISSION_REQUIRED' else 'capture'
                raise

    def set_desktop_allowed(self, enabled):
        with self.lock:
            self.desktop_allowed = enabled
            self._persist_preferences()
            self.desktop_error = ''
            if not enabled:
                self.revoke_pet_observation()
                self.stop('paused')
            return self.snapshot()

    def expire_frame(self, generation, observed):
        with self.lock:
            if self.generation == generation and getattr(self,"observed",None) == observed:
                self.frame = None

    def capture(self, raw, generation, *, continuous=False, policy_version=None):
        with self.lock:
            self.gate()
            if policy_version is not None:
                permissions.before_action(version=policy_version)
            elif native_desktop():
                self.check_shared_capture()
            if not self.observing or generation != self.generation: raise ComputerError('computer.revoked')
            if not continuous and (self.frames >= 120 or time.monotonic()-self.started_at > 600):
                self.stop('budget')
                raise ComputerError('computer.budget')
            if time.monotonic()-self.last < 2: raise ComputerError('computer.rate')
            data, width, height, _ = vision.normalize(raw)
            digest = hashlib.sha256(data).hexdigest()
            from PIL import Image, ImageStat

            pixels = Image.open(io.BytesIO(data)).convert("L").resize((16,16))
            self.signature = tuple(pixels.tobytes())
            self.unknown = ImageStat.Stat(pixels).mean[0] < 3
            self.frame = data
            self.frame_policy_version = policy_version
            self.last, self.observed = time.monotonic(), time.time()
            if self.expiry: self.expiry.cancel()
            self.expiry = threading.Timer(15, self.expire_frame, (self.generation,self.observed))
            self.expiry.daemon = True
            self.expiry.start()
            self.frames += 1
            changed = digest != self.digest
            self.digest = digest
            return dict(generation=self.generation,observedAt=self.observed,source=self.source,changed=changed,width=width,height=height)

    def claim_reaction(self, generation, client, lease):
        """Atomically reserve an optional reaction, without enqueueing suppressed work."""
        runtime.require_meeting(client, lease)
        with runtime.condition, self.lock:
            self.gate()
            different = self.reacted_signature is None or (self.signature is not None and sum(abs(a-b) for a,b in zip(self.signature,self.reacted_signature))/256 > 8)
            if (generation != self.generation or not self.observing or not self.frame
                    or time.monotonic()-self.last > 15 or not self.proactive or not self.reactions
                    or not different or getattr(self, "unknown", True) or self.analyses >= 12
                    or time.monotonic()-self.last_reaction < 30 or runtime.active or runtime.presentation or runtime.queue
                    or runtime.interrupt_hold):
                return None
            self.last_reaction = time.monotonic()
            self.reacted_signature = self.signature
            return {"generation": generation}

    def validate_frame(self):
        if self.frame_policy_version is not None:
            permissions.before_action(version=self.frame_policy_version)
        elif native_desktop():
            self.check_shared_capture()

    def stage_reaction(self, generation):
        """Project pixels once into the regular turn, never a separate inference."""
        from .observation import require_local, stage
        with self.lock:
            frame = self.frame
            source, observed = self.source, getattr(self, 'observed', None)
            def validate():
                with self.lock:
                    self.gate()
                    if (generation != self.generation or not self.observing or not self.proactive
                            or not self.reactions or not frame or self.frame is not frame or time.monotonic()-self.last > 15):
                        raise ComputerError('computer.revoked')
                    self.validate_frame()
            validate()
            if self.analyses >= 12: raise ComputerError('computer.budget')
            self.analyses += 1
        stage(require_local(runtime), frame, validate)
        return {"source": source, "observedAt": observed, "pixelsFollow": True}


computer = Computer()
activity_lifecycle.register("computer", activity_lifecycle.Controller(
    busy=lambda: computer.observing, stop=lambda reason: computer.stop(reason),
    revoke=lambda reason: computer.revoke(reason),
    reload=lambda: computer.reload_preferences(),
    withdraw_for_focus=lambda: computer.withdraw_for_focus(),
))
